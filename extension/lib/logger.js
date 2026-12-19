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
  // Checkboxes, switches and radio buttons: what was ticked is the row they belong to (an email, a task, a file), and the
  // list it's in (the inbox, a to-do list), never just "an input set to on".
  const TOGGLE = 'input[type=checkbox],input[type=radio],[role=checkbox],[role=switch],[role=radio],[role=menuitemcheckbox],[aria-checked],[aria-pressed]';
  const toggleOf = (t) => t.closest?.(TOGGLE) || null;
  const clean = (s, n) => String(s || '').trim().replace(/\s+/g, ' ').slice(0, n);
  const itemOf = (el) => {
    const row = el.closest('tr,[role=row],li,[role=listitem],[role=option],[role=treeitem],article,label') || el.parentElement;
    const own = clean(el.getAttribute('aria-label') || (el.labels?.[0]?.innerText) || '', 80);
    // A row's text is the item ("Substack · Weekly newsletter · 9:14 AM"); a lone label is the setting's name.
    const raw = row && row !== el ? row.getAttribute('aria-label') || row.innerText || '' : '';
    const text = clean(raw.split(/\n|\t| {2,}/).map((x) => x.trim()).filter((x) => x && x !== own).slice(0, 3).join(' · '), 90);
    return text || own || clean(el.name || el.id, 60) || 'an item';
  };
  const listOf = (el) => {
    for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
      const role = n.getAttribute('role') || '';
      if (/^(list|listbox|grid|table|tree|tabpanel|main|region|feed)$/.test(role) || /^(TABLE|UL|OL|MAIN|SECTION|FORM|FIELDSET)$/.test(n.tagName)) {
        const lab = n.getAttribute('aria-label') || (n.getAttribute('aria-labelledby') && document.getElementById(n.getAttribute('aria-labelledby'))?.innerText)
          || n.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > legend, :scope > caption')?.innerText;
        if (lab) return clean(lab, 50);
      }
    }
    const h = [...document.querySelectorAll('h1,h2,[role=heading]')].find((x) => x.offsetParent);
    return clean(h?.innerText || document.title.split(/ [-|·–—] /)[0], 50);
  };
  const stateOf = (el) => {
    const aria = el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed');
    return aria != null ? aria === 'true' || aria === 'mixed' : Boolean(el.checked);
  };
  const toggled = (el) => {
    const kind = /radio/.test(el.type || el.getAttribute('role') || '') ? 'radio' : /switch/.test(el.getAttribute('role') || '') ? 'switch' : 'checkbox';
    // The row and list now, while they're on the page (a click may remove the row next).
    const item = itemOf(el);
    const list = listOf(el);
    const bg = away();
    const write = () => {
      clearTimeout(el.__dcK);
      typing.delete(el);
      const on = stateOf(el);
      const verb = kind === 'radio' ? 'Chose' : kind === 'switch' ? (on ? 'Turned on' : 'Turned off') : on ? 'Checked' : 'Unchecked';
      log(`${verb} ${kind} "${item}" in "${list}"`, bg);
    };
    // A real checkbox has its new state already; a scripted one (aria-checked) after the page's own click handler,
    // so a moment later, or before the next click, whichever is first.
    if (el.tagName === 'INPUT') return write();
    typing.set(el, write);
    el.__dcK = setTimeout(write, 60);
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
    // A click on a checkbox's <label> clicks the box too; that second click is the one written down.
    if (e.target.tagName === 'LABEL' && e.target.control?.matches?.(TOGGLE)) return;
    const tg = toggleOf(e.target);
    if (tg && !secret(tg)) return toggled(tg);
    const el = e.target.closest?.('a,button,[role],input,label,summary') || e.target;
    const to = el.tagName === 'A' && el.href && !el.href.startsWith('javascript:') ? ` -> ${el.href.replace(/^https?:\/\//, '').slice(0, 70)}` : '';
    // A click on a row of a list (an email in the inbox, a task) says which row and which list.
    const row = el.closest?.('tr,[role=row],li,[role=listitem],[role=option],[role=treeitem]');
    if (row && row !== document.body) return log(`Clicked ${label(el)} in "${itemOf(el)}" (list "${listOf(row)}")${to}`);
    log(`Clicked ${label(el)}${where(el)}${to}`);
  }, true);
  addEventListener('change', (e) => {
    const el = e.target;
    if (!el.tagName || /^(checkbox|radio)$/.test(el.type)) return; // the click says it, with the row and the list
    if (typing.has(el)) {
      clearTimeout(el.__dcT);
      typing.delete(el); // the change says the same, once
    }
    log(secret(el) ? `Filled in ${label(el)} (private)` : `Set ${label(el)}${where(el)} to "${String(el.value ?? '').slice(0, 80)}"`);
  }, true);
  addEventListener('input', (e) => {
    const el = e.target;
    if (!el.isContentEditable && !/^(INPUT|TEXTAREA)$/.test(el.tagName)) return;
    if (secret(el) || /^(checkbox|radio|range|color|file|button|submit)$/.test(el.type)) return;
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
