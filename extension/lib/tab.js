// Reading and acting on the person's real tabs.
//
// pageRead and pageAct run inside the page (chrome.scripting, the extension's isolated world),
// so each must be self-contained. pageRead installs an activity log on first use: clicks,
// typing, changes, form submits and navigation, with private fields (passwords, cards, codes)
// never recorded. Actions by the AI agent are marked [AI] in that log.

function pageRead({ elements = false, drain = true } = {}) {
  const SECRET = /pass|pwd|card|cvc|cvv|ccnum|cc-|one-time|otp|ssn|security.?code|pin\b/i;
  const secret = (el) => (el.getAttribute?.('type') || '').toLowerCase() === 'password' || SECRET.test(`${el.name || ''} ${el.id || ''} ${el.getAttribute?.('autocomplete') || ''}`);
  const label = (el) => {
    let lab = '';
    try { lab = el.labels?.[0]?.innerText || ''; } catch {}
    const t = (lab || el.getAttribute?.('aria-label') || el.getAttribute?.('placeholder') || el.innerText || el.value || el.name || el.id || el.tagName || '').toString().trim().replace(/\s+/g, ' ');
    return `${(el.tagName || 'element').toLowerCase()} "${t.slice(0, 60)}"`;
  };
  if (!window.__dcRec) {
    window.__dcRec = true;
    window.__dcLog = []; // [seq, line]; each reader (task watcher, recorder) keeps its own place
    window.__dcSeq = 0;
    window.__dcAt = {};
    const log = (line) => {
      window.__dcLog.push([++window.__dcSeq, `${new Date().toLocaleTimeString()} ${window.__dcAgent ? '[AI] ' : ''}${line}`]);
      if (window.__dcLog.length > 200) window.__dcLog.shift();
    };
    addEventListener('click', (e) => log(`Clicked ${label(e.target.closest?.('a,button,[role],input,label,summary') || e.target)}`), true);
    addEventListener('change', (e) => {
      const el = e.target;
      if (!el.tagName) return;
      log(secret(el) ? `Filled in ${label(el)} (private)` : `Set ${label(el)} to "${String(el.value ?? '').slice(0, 80)}"`);
    }, true);
    addEventListener('input', (e) => {
      const el = e.target;
      if (!el.isContentEditable && !/^(INPUT|TEXTAREA)$/.test(el.tagName)) return;
      if (secret(el)) return;
      clearTimeout(el.__dcT);
      el.__dcT = setTimeout(() => log(`Typed in ${label(el)}: "${(el.isContentEditable ? el.innerText : el.value || '').slice(-80)}"`), 1500);
    }, true);
    addEventListener('submit', (e) => log(`Submitted form ${label(e.target)}`), true);
    log(`Opened ${location.href}`);
  }
  let events = [];
  if (drain) {
    const key = drain === true ? 'watch' : String(drain);
    const from = window.__dcAt[key] || 0;
    events = window.__dcLog.filter(([n]) => n > from).map(([, line]) => line);
    window.__dcAt[key] = window.__dcSeq;
  }
  const fields = [...document.querySelectorAll('input:not([type=hidden]),textarea,select')].slice(0, 40)
    .filter((el) => el.value && !secret(el) && !/^(button|submit|reset|checkbox|radio)$/.test(el.type)).map((el) => `${label(el)} = "${String(el.value).slice(0, 120)}"`);
  let list;
  if (elements) {
    document.querySelectorAll('[data-dc-ref]').forEach((el) => el.removeAttribute('data-dc-ref'));
    list = [];
    const SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=textbox],[contenteditable=""],[contenteditable=true]';
    for (const el of document.querySelectorAll(SEL)) {
      if (list.length >= 150) break;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      if (el.type === 'hidden' || el.disabled || r.width < 2 || r.height < 2 || st.visibility === 'hidden' || st.display === 'none') continue;
      const n = list.length + 1;
      el.setAttribute('data-dc-ref', String(n));
      const tag = el.tagName.toLowerCase();
      let extra = '';
      if (tag === 'a') extra = ` -> ${(el.href || '').slice(0, 120)}`;
      else if (secret(el)) extra = ' (private: the person fills this in)';
      else if (el.type === 'checkbox' || el.type === 'radio') extra = el.checked ? ' checked' : ' unchecked';
      else if ('value' in el && el.value && tag !== 'button') extra = ` value="${String(el.value).slice(0, 80)}"`;
      if (tag === 'select') extra += ` options: ${[...el.options].slice(0, 15).map((o) => o.text.trim()).join(' | ')}`;
      const where = r.bottom < 0 || r.top > innerHeight ? ' (off screen)' : '';
      list.push(`[${n}] ${tag}${el.type && tag === 'input' ? `[type=${el.type}]` : ''} ${label(el).replace(/^\S+ /, '')}${extra}${where}`);
    }
  }
  return { url: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, 8000), fields, events, elements: list };
}

function pageAct(a) {
  const SECRET = /pass|pwd|card|cvc|cvv|ccnum|cc-|one-time|otp|ssn|security.?code|pin\b/i;
  const secret = (el) => (el.getAttribute?.('type') || '').toLowerCase() === 'password' || SECRET.test(`${el.name || ''} ${el.id || ''} ${el.getAttribute?.('autocomplete') || ''}`);
  window.__dcAgent = true;
  clearTimeout(window.__dcAgentT);
  window.__dcAgentT = setTimeout(() => (window.__dcAgent = false), 2500);
  const key = (el, k) => {
    const init = { key: k, code: k === 'Enter' ? 'Enter' : k, keyCode: k === 'Enter' ? 13 : k === 'Escape' ? 27 : k === 'Tab' ? 9 : 0, bubbles: true, cancelable: true };
    const go = el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    if (go && k === 'Enter' && el.form && el.tagName === 'INPUT') el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
  };
  const el = a.ref != null ? document.querySelector(`[data-dc-ref="${Number(a.ref)}"]`) : document.activeElement || document.body;
  if (!el) return { ok: false, note: `No element [${a.ref}] on the page now. Look at the latest list.` };
  el.scrollIntoView?.({ block: 'center' });
  switch (a.action) {
    case 'click':
      el.focus?.();
      el.click();
      return { ok: true };
    case 'type': {
      if (secret(el)) return { ok: false, note: 'That is a private field (password, card or code). The person has to fill it in.' };
      const text = String(a.text ?? '');
      el.focus();
      if (el.isContentEditable) {
        document.getSelection().selectAllChildren(el);
        document.execCommand('insertText', false, text);
      } else {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (a.submit) key(el, 'Enter');
      return { ok: true };
    }
    case 'select': {
      const v = String(a.value ?? '');
      const opt = [...(el.options || [])].find((o) => o.text.trim() === v || o.value === v);
      if (!opt) return { ok: false, note: `No option “${v}”` };
      el.value = opt.value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }
    case 'key':
      key(document.activeElement || document.body, String(a.key || 'Enter'));
      return { ok: true };
    case 'scroll':
      window.scrollBy(0, (a.direction === 'up' ? -1 : 1) * innerHeight * 0.8);
      return { ok: true };
    default:
      return { ok: false, note: `Unknown action ${a.action}` };
  }
}

const readable = (url) => /^https?:\/\//.test(url || '');

export async function activeTab() {
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return t || null;
}

// The page's text, recent activity and (optionally) its numbered elements; null if it can't be read.
// drain: true (the task watcher) or a reader's name ('rec'): returns the activity that reader hasn't seen yet.
export async function read(tabId, opts = {}) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !readable(tab.url)) return null;
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: pageRead, args: [opts] });
    return res?.result || null;
  } catch {
    return null; // pages Chrome doesn't let extensions read (the Web Store, other extensions…)
  }
}

export async function act(tabId, action) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: pageAct, args: [action] });
    await new Promise((r) => setTimeout(r, 900));
    await waitLoaded(tabId, 6000);
    return res?.result || { ok: true };
  } catch (e) {
    return { ok: false, note: e.message };
  }
}

function waitLoaded(tabId, ms) {
  return new Promise((resolve) => {
    const done = () => {
      chrome.tabs.onUpdated.removeListener(on);
      clearTimeout(timer);
      resolve();
    };
    const on = (id, info) => id === tabId && info.status === 'complete' && done();
    const timer = setTimeout(done, ms);
    chrome.tabs.onUpdated.addListener(on);
    chrome.tabs.get(tabId).then((t) => t.status === 'complete' && done()).catch(done);
  });
}

export async function navigate(tabId, url) {
  if (!readable(url)) return { ok: false, note: 'Only http(s) addresses' };
  await chrome.tabs.update(tabId, { url });
  await new Promise((r) => setTimeout(r, 300));
  await waitLoaded(tabId, 15000);
  return { ok: true };
}

// A JPEG of what the tab shows, at most 1280 wide, as a data URL; null if it can't be captured.
export async function screenshot(tab, maxW = 1280) {
  try {
    if (!tab.active) return null;
    const raw = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
    const bmp = await createImageBitmap(await (await fetch(raw)).blob());
    const scale = Math.min(1, maxW / bmp.width);
    const c = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.6 });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return `data:image/jpeg;base64,${btoa(bin)}`;
  } catch {
    return null;
  }
}
