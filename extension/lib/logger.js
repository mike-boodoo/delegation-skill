// The activity log, in each page (the extension's isolated world). While recording is on it is registered as a
// content script, so it is in every page from the start, including pages an agent such as Claude in Chrome opens in
// the background; "Refresh recorder" and every read also inject it into pages that were open before.
//
// Nothing here knows any particular site. Every line says, in the page's own words:
//   - what was acted on: its kind (button, link, checkbox, textbox…) and name;
//   - where it is: the named structure around it, nearest first, from the page's roles and headings
//     ("› row "Substack · Weekly newsletter · 9:14 AM" › table "Inbox""), whatever the site calls them;
//   - what it did: after a click, key or submit, what visibly changed: rows that appeared or went away, things that
//     became checked, selected, pressed or expanded ("Result: removed 2 rows from table "Inbox": …").
// That is enough for the model (or actions.js without one) to say what an action meant on any site.
//
// Private fields (passwords, cards, codes) are never recorded, only that they were filled in. Each line says who
// probably acted: "[AI]" for this extension's own agent, "[bg]" when the page wasn't in front of the person (hidden
// or without focus), which a person can't click or type in, so an agent did it.
(() => {
  if (window.__dcRec) return;
  window.__dcRec = true;
  window.__dcLog = []; // [seq, line]; each reader (task watcher, recorder) keeps its own place in __dcAt
  window.__dcSeq = 0;
  window.__dcAt = {};

  const SECRET = /pass|pwd|card|cvc|cvv|ccnum|cc-|one-time|otp|ssn|security.?code|pin\b/i;
  const secret = (el) => (el.getAttribute?.('type') || '').toLowerCase() === 'password' || SECRET.test(`${el.name || ''} ${el.id || ''} ${el.getAttribute?.('autocomplete') || ''}`);
  const clean = (s, n) => String(s || '').trim().replace(/\s+/g, ' ').slice(0, n);
  // A block's text as its parts ("Substack · Weekly newsletter · 9:14 AM"), from the layout when it's on the page,
  // from its children when it's already gone.
  const parts = (node, n = 3) => {
    const raw = node.isConnected && node.innerText != null ? node.innerText : [...(node.children || [])].map((c) => c.textContent).join('\n') || node.textContent || '';
    return clean(raw.split(/\n|\t| {2,}/).map((x) => x.trim()).filter(Boolean).slice(0, n).join(' · '), 90);
  };

  // The role a node plays, from ARIA or its tag.
  const TAG_ROLE = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', TR: 'row', LI: 'listitem', TABLE: 'table', UL: 'list', OL: 'list', ARTICLE: 'article', DIALOG: 'dialog', FORM: 'form', NAV: 'navigation', MAIN: 'main', SECTION: 'region', ASIDE: 'complementary', HEADER: 'banner', FIELDSET: 'group', DETAILS: 'group', SUMMARY: 'button', LABEL: 'label', IMG: 'image', H1: 'heading', H2: 'heading', H3: 'heading' };
  const INPUT_ROLE = { checkbox: 'checkbox', radio: 'radio', range: 'slider', button: 'button', submit: 'button', reset: 'button', search: 'searchbox', file: 'file input' };
  const roleOf = (n) => {
    const r = n.getAttribute?.('role');
    if (r && r !== 'presentation' && r !== 'none') return r.split(' ')[0];
    if (n.tagName === 'INPUT') return INPUT_ROLE[n.type] || 'textbox';
    if (n.isContentEditable && n.getAttribute?.('contenteditable') != null) return 'textbox';
    return TAG_ROLE[n.tagName] || '';
  };
  // Items are named by their content; collections and regions by their label or heading.
  const ITEM = /^(row|listitem|article|option|treeitem|gridcell|cell|card|menuitem|tab)$/;
  const PLACE = /^(table|grid|list|listbox|tree|treegrid|feed|tabpanel|dialog|alertdialog|form|region|main|navigation|complementary|banner|group|search|toolbar|menu|menubar|tablist)$/;
  const labelled = (n) => {
    const by = n.getAttribute?.('aria-labelledby');
    return n.getAttribute?.('aria-label') || (by && by.split(' ').map((id) => document.getElementById(id)?.innerText || '').join(' ')) || '';
  };
  const nameOf = (n, role = roleOf(n)) => {
    const own = labelled(n);
    if (own) return clean(own, 90);
    if (ITEM.test(role)) return parts(n);
    if (PLACE.test(role)) {
      // Its own heading, not one of its items' (a list of job cards isn't named after the first job).
      const h = n.querySelector?.(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > legend, :scope > caption, :scope > header h1, :scope > header h2, :scope > header h3, :scope > [role=heading]');
      return clean(h?.innerText || n.getAttribute?.('title') || '', 60);
    }
    return '';
  };
  // What was acted on: kind and name ("checkbox "Select"", "button "Archive"", "link "Senior Engineer"").
  const control = (el) => {
    const role = roleOf(el) || el.tagName?.toLowerCase() || 'element';
    // A label's own words, without the control inside it (a dropdown's options, a box's text).
    let lab = '';
    try {
      const l = el.labels?.[0];
      if (l) lab = [...l.childNodes].filter((c) => c.nodeType === 3 || (c.nodeType === 1 && !c.contains(el) && !/^(SELECT|INPUT|TEXTAREA)$/.test(c.tagName))).map((c) => c.textContent).join(' ');
    } catch {}
    const field = /^(textbox|searchbox|combobox|checkbox|radio|switch|slider|file input)$/.test(role);
    const name = PLACE.test(role) || ITEM.test(role)
      ? nameOf(el, role)
      : clean(lab || labelled(el) || el.getAttribute?.('placeholder') || el.getAttribute?.('title') || el.getAttribute?.('alt') || (field ? '' : el.innerText) || (field ? '' : el.value) || el.name || '', 60);
    return `${role} "${clean(name, 60)}"`;
  };
  // Where it is: the named structure around it, nearest first, at most three levels.
  const around = (el, max = 3) => {
    const out = [];
    const seen = new Set([clean(control(el).replace(/^\S+ "|"$/g, ''), 90)]);
    for (let n = el.parentElement; n && n !== document.documentElement && out.length < max; n = n.parentElement) {
      const role = roleOf(n);
      if (!role || !(ITEM.test(role) || PLACE.test(role))) continue;
      const name = nameOf(n, role);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(`${role} "${name}"`);
    }
    return out.length ? ` › ${out.join(' › ')}` : '';
  };
  // The nearest named collection or region at or above a node ("table "Inbox"").
  const placeOf = (node) => {
    for (let n = node; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      const role = roleOf(n);
      if (!PLACE.test(role)) continue;
      const name = nameOf(n, role);
      if (name) return `${role} "${name}"`;
    }
    return '';
  };
  // The thing a click is really on: the nearest control, else the element itself.
  const actionable = (t) => t.closest?.('a,button,input,select,textarea,summary,label,[role=button],[role=link],[role=checkbox],[role=switch],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=option],[role=row],[role=listitem],[role=treeitem],[contenteditable=""],[contenteditable=true],[tabindex]') || t;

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

  // Typing (and a scripted checkbox's new state) is written down once it settles, or before the next click, key or
  // submit, so the order stays right.
  const pending = new Map(); // element -> write it down now
  const flush = () => {
    for (const [, write] of pending) write();
    pending.clear();
  };

  // ---------------------------------------------------------------- what an action changed
  // For a moment after a click, key or submit: rows or items that appeared or went away, and anything that became
  // checked, selected, pressed, expanded or opened. Written as one "Result:" line.
  const STATE = ['aria-checked', 'aria-selected', 'aria-pressed', 'aria-expanded', 'aria-current', 'checked', 'open'];
  let watch = null;
  const changed = () => {
    if (watch) return watch;
    const w = { added: [], removed: [], states: new Map(), updates: new Map(), skip: new Set(), bg: away() };
    const itemAbove = (n) => {
      for (let x = n; x && x.nodeType === 1 && x !== document.body; x = x.parentElement) if (ITEM.test(roleOf(x))) return x;
      return null;
    };
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'attributes') {
          const role = roleOf(r.target);
          if (!role || w.skip.has(r.target)) continue;
          const v = r.target.getAttribute(r.attributeName);
          if (v === r.oldValue) continue;
          w.states.set(r.target, { attr: r.attributeName, v });
          continue;
        }
        // Something inside an item changed ("Easy Apply" became "Applied", a status, a count).
        const host = itemAbove(r.target);
        if (host) {
          const now = [...r.addedNodes].map((n) => clean(n.textContent, 60)).filter(Boolean).join(' ');
          if (now && !w.updates.has(host)) w.updates.set(host, { before: parts(host), now });
          else if (now) w.updates.get(host).now = now;
        }
        for (const [list, nodes] of [[w.added, r.addedNodes], [w.removed, r.removedNodes]]) {
          for (const n of nodes) {
            if (n.nodeType !== 1) continue;
            const role = roleOf(n);
            if (ITEM.test(role)) list.push({ n, role, parent: r.target });
          }
        }
      }
    });
    mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: STATE });
    setTimeout(() => {
      mo.disconnect();
      watch = null;
      const bits = [];
      const group = (list, verb, prep) => {
        if (!list.length) return;
        if (list.length > 40) return bits.push(`${verb} ${list.length} items`);
        const where = placeOf(list[0].parent);
        const names = list.slice(0, 4).map((x) => `"${parts(x.n, 3)}"`).filter((x) => x !== '""');
        bits.push(`${verb} ${list.length} ${list[0].role}${list.length > 1 ? 's' : ''}${where ? ` ${prep} ${where}` : ''}${names.length ? `: ${names.join(', ')}` : ''}`);
      };
      group(w.removed.filter((x) => !w.added.some((a) => a.n === x.n)), 'removed', 'from');
      group(w.added.filter((x) => x.n.isConnected), 'added', 'to');
      for (const [n, u] of [...w.updates].slice(0, 4)) {
        if (!n.isConnected || w.added.some((a) => a.n === n)) continue;
        bits.push(`updated ${roleOf(n)} "${clean(u.before, 70)}"${placeOf(n.parentElement) ? ` in ${placeOf(n.parentElement)}` : ''}: now shows "${u.now}"`);
      }
      const states = [...w.states].filter(([n]) => n.isConnected).slice(0, 6);
      for (const [n, { attr, v }] of states) {
        const on = v === 'true' || v === '' || (attr === 'aria-current' && v && v !== 'false');
        const word = { 'aria-checked': on ? 'checked' : 'unchecked', checked: on ? 'checked' : 'unchecked', 'aria-selected': on ? 'selected' : 'unselected', 'aria-pressed': on ? 'pressed' : 'unpressed', 'aria-expanded': on ? 'expanded' : 'collapsed', open: v != null ? 'opened' : 'closed', 'aria-current': on ? 'now current' : 'no longer current' }[attr];
        bits.push(`${word} ${control(n).replace(/ ""$/, "")}${around(n, 2)}`);
      }
      if (bits.length) log(`Result: ${bits.join('; ')}`, w.bg);
    }, 700);
    return (watch = w);
  };

  // ---------------------------------------------------------------- checkboxes, switches, radio buttons
  // Written with their new state and what they belong to, never as "an input set to on".
  const TOGGLE = 'input[type=checkbox],input[type=radio],[role=checkbox],[role=switch],[role=radio],[role=menuitemcheckbox],[aria-checked],[aria-pressed]';
  const stateOf = (el) => {
    const aria = el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed');
    return aria != null ? aria === 'true' || aria === 'mixed' : Boolean(el.checked);
  };
  const toggled = (el, w) => {
    w.skip.add(el); // its own new state is this line, not a result
    const what = control(el);
    const where = around(el); // now, while it's on the page (the click may remove its row next)
    const bg = away();
    const write = () => {
      clearTimeout(el.__dcK);
      pending.delete(el);
      const on = stateOf(el);
      const role = roleOf(el);
      const verb = /radio/.test(role) ? 'Chose' : role === 'switch' ? (on ? 'Turned on' : 'Turned off') : on ? 'Checked' : 'Unchecked';
      log(`${verb} ${what}${where}`, bg);
    };
    if (el.tagName === 'INPUT') return write(); // a real checkbox has its new state already
    pending.set(el, write); // a scripted one gets it from the page's own click handler, a moment later
    el.__dcK = setTimeout(write, 60);
  };

  // ---------------------------------------------------------------- events
  addEventListener('click', (e) => {
    // A click on a checkbox's <label> clicks the box too; that second click is the one written down.
    if (e.target.tagName === 'LABEL' && e.target.control) return;
    flush();
    const w = changed();
    const tg = e.target.closest?.(TOGGLE);
    if (tg && !secret(tg)) return toggled(tg, w);
    const el = actionable(e.target);
    const to = el.tagName === 'A' && el.href && !el.href.startsWith('javascript:') ? ` -> ${el.href.replace(/^https?:\/\//, '').slice(0, 70)}` : '';
    log(`Clicked ${control(el)}${around(el)}${to}`);
  }, true);
  addEventListener('change', (e) => {
    const el = e.target;
    if (!el.tagName || /^(checkbox|radio)$/.test(el.type)) return; // the click says it
    if (pending.has(el)) {
      clearTimeout(el.__dcT);
      pending.delete(el); // the change says the same, once
    }
    const value = el.tagName === 'SELECT' ? el.selectedOptions?.[0]?.text || el.value : el.type === 'file' ? [...(el.files || [])].map((f) => f.name).join(', ') : el.value;
    log(secret(el) ? `Filled in ${control(el)}${around(el)} (private)` : `Set ${control(el)}${around(el)} to "${clean(value, 80)}"`);
  }, true);
  addEventListener('input', (e) => {
    const el = e.target;
    if (!el.isContentEditable && !/^(INPUT|TEXTAREA)$/.test(el.tagName)) return;
    if (secret(el) || /^(checkbox|radio|range|color|file|button|submit)$/.test(el.type)) return;
    const bg = away();
    clearTimeout(el.__dcT);
    const write = () => {
      clearTimeout(el.__dcT);
      pending.delete(el);
      log(`Typed in ${control(el)}${around(el)}: "${(el.isContentEditable ? el.innerText : el.value || '').replace(/\s+/g, ' ').slice(-80)}"`, bg);
    };
    pending.set(el, write);
    el.__dcT = setTimeout(write, 1500);
  }, true);
  // Enter in a field, and keyboard shortcuts (a key outside any field, like "e" to archive), with what was selected
  // or in focus when it was pressed.
  addEventListener('keydown', (e) => {
    const el = e.target;
    if (!el?.tagName || e.repeat) return;
    const editable = el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    if (editable) {
      if (e.key !== 'Enter' || e.shiftKey || secret(el)) return;
      flush();
      changed();
      return log(`Pressed Enter in ${control(el)}${around(el)}`);
    }
    const shortcut = (e.key.length === 1 && /\S/.test(e.key)) || /^(Delete|Backspace|Enter|Escape)$/.test(e.key);
    if (!shortcut) return;
    flush();
    changed();
    const mods = `${e.ctrlKey ? 'Ctrl+' : ''}${e.metaKey ? 'Cmd+' : ''}${e.altKey ? 'Alt+' : ''}`;
    const focus = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    const selected = [...document.querySelectorAll('[aria-selected=true],[aria-checked=true],input[type=checkbox]:checked')].filter((n) => n.offsetParent).slice(0, 4);
    const on = selected.length ? ` with ${selected.length} selected${around(selected[0], 2)}` : focus ? ` on ${control(focus)}${around(focus, 2)}` : '';
    log(`Pressed key "${mods}${e.key}"${on}`);
  }, true);
  // Copy and paste, so work carried from one tab to another shows (never from or into private fields).
  const sel = () => clean(getSelection?.() || '', 400);
  addEventListener('copy', (e) => {
    if (e.target?.tagName && secret(e.target)) return;
    const t = sel() || clean(e.target?.value, 400);
    if (t) log(`Copied "${t.slice(0, 80)}"${e.target?.closest ? around(e.target) : ''}`);
  }, true);
  addEventListener('cut', (e) => {
    if (e.target?.tagName && secret(e.target)) return;
    const t = sel();
    if (t) log(`Cut "${t.slice(0, 80)}"`);
  }, true);
  addEventListener('paste', (e) => {
    const el = e.target;
    if (el?.tagName && secret(el)) return;
    const t = clean(e.clipboardData?.getData('text'), 400);
    if (t) log(`Pasted "${t.slice(0, 80)}" into ${el?.tagName ? control(el) + around(el) : 'the page'}`);
  }, true);
  addEventListener('submit', (e) => {
    flush();
    changed();
    log(`Submitted ${control(e.target)}${around(e.target)}`);
  }, true);
  log(`Opened ${location.href}`);
})();
