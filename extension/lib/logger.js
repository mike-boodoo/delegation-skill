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
  // Where on the page: the heading of the dialog, form, section, card or row around an element, so a line says what
  // the click was for ("Clicked button "Add" in "Groceries"") and the derived action can say what it meant.
  const where = (el) => {
    const box = el.closest?.('dialog,[role=dialog],form,section,article,li,tr,[role=listitem],[role=row],fieldset');
    if (!box) return '';
    const h = box.getAttribute('aria-label') || box.querySelector('h1,h2,h3,h4,legend,[role=heading],caption,strong')?.innerText || (/^(LI|TR)$/.test(box.tagName) ? box.innerText : '');
    const t = String(h || '').trim().replace(/\s+/g, ' ').slice(0, 50);
    return t && !label(el).includes(t) ? ` in "${t}"` : '';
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
    const el = e.target.closest?.('a,button,[role],input,label,summary') || e.target;
    const to = el.tagName === 'A' && el.href && !el.href.startsWith('javascript:') ? ` -> ${el.href.replace(/^https?:\/\//, '').slice(0, 70)}` : '';
    log(`Clicked ${label(el)}${where(el)}${to}`);
  }, true);
  addEventListener('change', (e) => {
    const el = e.target;
    if (!el.tagName) return;
    if (typing.has(el)) {
      clearTimeout(el.__dcT);
      typing.delete(el); // the change says the same, once
    }
    log(secret(el) ? `Filled in ${label(el)} (private)` : `Set ${label(el)}${where(el)} to "${String(el.value ?? '').slice(0, 80)}"`);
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
      log(`Typed in ${label(el)}${where(el)}: "${(el.isContentEditable ? el.innerText : el.value || '').slice(-80)}"`, bg);
    };
    typing.set(el, write);
    el.__dcT = setTimeout(write, 1500);
  }, true);
  // Enter in a field often sends or searches without a form.
  addEventListener('keydown', (e) => {
    const el = e.target;
    if (e.key !== 'Enter' || e.shiftKey || !el.tagName || !(el.isContentEditable || /^(INPUT|TEXTAREA)$/.test(el.tagName)) || secret(el)) return;
    flush();
    log(`Pressed Enter in ${label(el)}${where(el)}`);
  }, true);
  // Copy and paste, so work carried from one tab to another shows (never from or into private fields).
  const sel = () => String(getSelection?.() || '').trim().replace(/\s+/g, ' ');
  addEventListener('copy', (e) => {
    if (e.target?.tagName && secret(e.target)) return;
    const t = sel() || String(e.target?.value || '').trim();
    if (t) log(`Copied "${t.slice(0, 80)}"${e.target?.closest ? where(e.target) : ''}`);
  }, true);
  addEventListener('cut', (e) => {
    if (e.target?.tagName && secret(e.target)) return;
    const t = sel();
    if (t) log(`Cut "${t.slice(0, 80)}"`);
  }, true);
  addEventListener('paste', (e) => {
    const el = e.target;
    if (el?.tagName && secret(el)) return;
    const t = (e.clipboardData?.getData('text') || '').trim().replace(/\s+/g, ' ');
    if (t) log(`Pasted "${t.slice(0, 80)}" into ${el?.tagName ? label(el) + where(el) : 'the page'}`);
  }, true);
  addEventListener('submit', (e) => {
    flush();
    log(`Submitted form ${label(e.target)}`);
  }, true);
  log(`Opened ${location.href}`);
})();
