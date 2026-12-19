// The activity log, in each page (the extension's isolated world). While recording is on it is registered as a
// content script, so it is in every page from the start, including pages an agent such as Claude in Chrome opens in
// the background; "Refresh recorder" and every read also inject it into pages that were open before.
//
// It notes clicks, typing, changes and form submits (private fields: never their value), and navigation. Each
// line says who probably acted: "[AI]" for this extension's own agent, "[bg]" when the page wasn't in front of the
// person (hidden or without focus), which a person can't click or type in, so an agent did it.
(() => {
  if (window.__dcRec) return;
  window.__dcRec = true;
  window.__dcLog = []; // [seq, line]; each reader (task watcher, recorder) keeps its own place in __dcAt
  window.__dcSeq = 0;
  window.__dcAt = {};
  const SECRET = /pass|pwd|card|cvc|cvv|ccnum|cc-|one-time|otp|ssn|security.?code|pin\b/i;
  const secret = (el) => (el.getAttribute?.('type') || '').toLowerCase() === 'password' || SECRET.test(`${el.name || ''} ${el.id || ''} ${el.getAttribute?.('autocomplete') || ''}`);
  const label = (el) => {
    let lab = '';
    try { lab = el.labels?.[0]?.innerText || ''; } catch {}
    const t = (lab || el.getAttribute?.('aria-label') || el.getAttribute?.('placeholder') || el.innerText || el.value || el.name || el.id || el.tagName || '').toString().trim().replace(/\s+/g, ' ');
    return `${(el.tagName || 'element').toLowerCase()} "${t.slice(0, 60)}"`;
  };
  const away = () => {
    try {
      return document.hidden || !document.hasFocus();
    } catch {
      return false;
    }
  };
  const log = (line, bg = away()) => {
    window.__dcLog.push([++window.__dcSeq, `${new Date().toLocaleTimeString()} ${window.__dcAgent ? '[AI] ' : bg ? '[bg] ' : ''}${line}`]);
    if (window.__dcLog.length > 300) window.__dcLog.shift();
  };
  // Typing is written down once it pauses, or before the next click or submit, so the order stays right.
  const typing = new Map(); // element -> write it down now
  const flush = () => {
    for (const [, write] of typing) write();
    typing.clear();
  };
  addEventListener('click', (e) => {
    flush();
    log(`Clicked ${label(e.target.closest?.('a,button,[role],input,label,summary') || e.target)}`);
  }, true);
  addEventListener('change', (e) => {
    const el = e.target;
    if (!el.tagName) return;
    if (typing.has(el)) {
      clearTimeout(el.__dcT);
      typing.delete(el); // the change says the same, once
    }
    log(secret(el) ? `Filled in ${label(el)} (private)` : `Set ${label(el)} to "${String(el.value ?? '').slice(0, 80)}"`);
  }, true);
  addEventListener('input', (e) => {
    const el = e.target;
    if (!el.isContentEditable && !/^(INPUT|TEXTAREA)$/.test(el.tagName)) return;
    if (secret(el)) return;
    const bg = away();
    clearTimeout(el.__dcT);
    const write = () => {
      clearTimeout(el.__dcT);
      typing.delete(el);
      log(`Typed in ${label(el)}: "${(el.isContentEditable ? el.innerText : el.value || '').slice(-80)}"`, bg);
    };
    typing.set(el, write);
    el.__dcT = setTimeout(write, 1500);
  }, true);
  addEventListener('submit', (e) => {
    flush();
    log(`Submitted form ${label(e.target)}`);
  }, true);
  log(`Opened ${location.href}`);
})();
