// Copied from app/js/actions.js by extension/sync-shared.sh; edit the original.
// Literal recorder lines -> what they meant, on any site, without knowing the site.
//
// The page log (extension/lib/logger.js) writes each action with what was acted on, the named structure around it
// (› row "…" › table "Inbox") and what it changed ("Result: removed 2 rows from table "Inbox": …"). From that alone:
//   - ticking items, then a button, is one action on those items: "Archived 2 from Inbox: “Substack…”, “LinkedIn…”";
//   - a button on an item that opens a form, the form's fields and its submit are one action on that item:
//     "Applied to “Senior Frontend Engineer · Acme Corp” with Resume “Resume_2026.pdf”, Phone “555-0100”";
//   - typing then a button: "Added “Buy milk” to To-do"; a copy in one tab and a paste in another: "Carried …".
// Each action is at most 25 words, keeps the line numbers it came from, and says whether an agent did it.
//
// The model does this better (api/_lib/derive-core.js: narrate and derive, with pictures of the tab); this is what
// runs without one, and for lines the model hasn't seen yet. Shared by the app, the server and the extension
// (copied by extension/sync-shared.sh).

export const MAX_WORDS = 25;

// At most `n` words; longer text ends with "…".
export function clampWords(text, n = MAX_WORDS) {
  const w = String(text || '').trim().split(/\s+/).filter(Boolean);
  return w.length <= n ? w.join(' ') : `${w.slice(0, n).join(' ').replace(/[,;:.]$/, '')}…`;
}

const short = (s, n = 6) => clampWords(String(s || '').replace(/[“”"]/g, ''), n);
const q = (s, n = 6) => `“${short(s, n)}”`;
const agentSays = (text, agent) => (agent && !/^Agent /.test(text) ? `Agent ${text.charAt(0).toLowerCase()}${text.slice(1)}` : text);

// What a control's words stand for: general English verbs, matched from any word of its name ("Easy Apply" ->
// Applied). [pattern, past tense, how it joins a place ("Added X to the list"), how it joins its object ("Applied to X")]
const VERBS = [
  [/^mark(ed)? as read/, 'Marked as read', 'in'], [/^mark(ed)? as unread/, 'Marked as unread', 'in'],
  [/^mark(ed)? (as )?(done|complete)|^(done|complete|finish|resolve)$/, 'Marked as done', 'in'],
  [/^archive/, 'Archived', 'from'], [/^(delete|remove|trash|discard)/, 'Deleted', 'from'], [/^(report spam|spam)/, 'Reported as spam', 'in'],
  [/^move\b/, 'Moved', 'in'], [/^(label|tag)\b/, 'Labeled', 'in'], [/^snooze/, 'Snoozed', 'in'],
  [/^(add|\+$)/, 'Added', 'to'], [/^(create|new)\b/, 'Created', 'in'], [/^save/, 'Saved', 'in'],
  [/^send\b/, 'Sent', 'on'], [/^(reply|respond)/, 'Replied', 'in', 'to'], [/^(post|publish|tweet|share)/, 'Posted', 'on'], [/^comment/, 'Commented', 'on', 'on'],
  [/^(search|find|look up)/, 'Searched for', 'on'], [/^(edit|update|change|rename)/, 'Updated', 'on'],
  [/^(buy|checkout|order|pay|purchase)/, 'Ordered', 'on'], [/^(book|reserve)/, 'Booked', 'on'],
  [/^(sign in|log in|login)/, 'Signed in to', ''], [/^(sign up|register|join)/, 'Signed up', 'on', 'for'],
  [/^upload/, 'Uploaded', 'to'], [/^download/, 'Downloaded', 'from'], [/^(apply|application)/, 'Applied', 'in', 'to'],
  [/^submit/, 'Submitted', 'on'], [/^(approve|accept|confirm|agree|yes|ok)$/, 'Confirmed', 'on'], [/^(cancel|close|dismiss|skip|no)$/, 'Dismissed', 'on'],
  [/^(next|continue|proceed)$/, 'Moved on', 'in'], [/^(back|previous)$/, 'Went back', 'in'], [/^(like|star|favou?rite|upvote|heart)/, 'Liked', 'on'],
  [/^(follow|subscribe)/, 'Followed', 'on'], [/^connect/, 'Connected with', 'on'], [/^message$/, 'Messaged', 'on'], [/^invite/, 'Invited', 'to'],
  [/^assign/, 'Assigned', 'in'], [/^schedule/, 'Scheduled', 'in'], [/^(run|start|play|launch)/, 'Ran', 'on'], [/^merge/, 'Merged', 'in'],
  [/^(copy|duplicate)/, 'Copied', 'in'], [/^(filter|sort)/, 'Filtered', 'in'], [/^export/, 'Exported', 'from'], [/^import/, 'Imported', 'into'],
  [/^select all/, 'Selected everything', 'in'], [/^(open|view|show|expand|see)/, 'Opened', 'in'],
];
export const verbOf = (name) => {
  const words = String(name || '').toLowerCase().replace(/[^a-z0-9+ ]/g, ' ').trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const rest = words.slice(i).join(' ');
    const hit = VERBS.find(([re]) => re.test(rest));
    if (hit) return { verb: hit[1], prep: hit[2], obj: hit[3] || '', word: words[i] };
  }
  return null;
};
const enterVerb = (field) => (/search|query|find|filter|look|where|destination|location|address/i.test(field) ? { verb: 'Looked up', prep: 'on' } : /message|reply|comment|chat|tweet|post|prompt|ask|write/i.test(field) ? { verb: 'Sent', prep: 'on' } : { verb: 'Entered', prep: 'in' });
// "Marked as done" + "X" -> "Marked X as done"; "Applied" (to) + "X" -> "Applied to X".
const say = (v, obj) => {
  const m = /^(Marked|Reported) as (.+)$/.exec(v.verb);
  return m ? `${m[1]} ${obj} as ${m[2]}` : `${v.verb}${v.obj ? ` ${v.obj}` : ''} ${obj}`;
};

// The roles that are items (named by their content) and places (named by their label or heading).
const ITEM = /^(row|listitem|article|option|treeitem|gridcell|cell|card|menuitem|tab)$/;
const PLACE = /^(table|grid|list|listbox|tree|treegrid|feed|tabpanel|dialog|alertdialog|form|region|main|navigation|complementary|banner|group|search|toolbar|menu|menubar|tablist)$/;
const FORMISH = /^(form|dialog|alertdialog)$/;

// `role "name" › role "name" › …` -> { role, name, item, place, form }. Older recordings wrote
// `tag "label" in "ctx" (list "x")`; those read as an item in a list.
export function ref(s) {
  const text = String(s || '');
  const all = [...text.matchAll(/(?:^|› )([\w ]+?) "((?:[^"\\]|\\.)*)"/g)].map((m) => ({ role: m[1].trim(), name: m[2] }));
  const head = all[0] || { role: '', name: text };
  const chain = all.slice(1);
  const old = /^(\w+) "(.*?)"(?: in "(.*?)")?(?: \(list "(.*?)"\))?/.exec(text);
  if (old && !text.includes('›') && (old[3] || old[4])) {
    if (old[4]) chain.push({ role: 'row', name: old[3] || '' }, { role: 'list', name: old[4] });
    else chain.push({ role: 'row', name: old[3] });
  }
  return {
    role: head.role,
    name: head.name,
    item: chain.find((c) => ITEM.test(c.role) && c.name)?.name || '',
    place: chain.find((c) => PLACE.test(c.role) && !FORMISH.test(c.role) && c.name)?.name || '',
    form: chain.find((c) => FORMISH.test(c.role) && c.name)?.name || '',
  };
}

// lines: the recorder's lines ("[+3] [Agent] Clicked …"). Returns [{ text, lines: [i…], agent }].
export function figurative(lines) {
  const out = [];
  const fresh = () => ({ page: null, pending: new Map(), sel: null, clip: null, linkAt: -1, flow: null });
  const actor = { user: fresh(), agent: fresh() };
  const emit = (text, idx, agent, extra = {}) => {
    const a = { text: clampWords(agentSays(text, agent)), lines: idx, agent, ...extra };
    out.push(a);
    return a;
  };
  const pageName = (st) => (st.page ? short(st.page.title || st.page.host, 7) : 'the page');
  const placeName = (st, r) => short(r.place || r.form || pageName(st), 6);
  // "Flights to Lisbon - Google Flights" -> "Flights to Lisbon"; "Inbox (3) - Gmail" -> "Gmail inbox"
  const titleOf = (title, host) => {
    let t = String(title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*\(\d+\)/, '').trim();
    const p = t.split(/\s+[-|·–—]\s+/);
    if (p.length > 1) t = /^(inbox|home|dashboard|untitled)/i.test(p[0]) ? `${p.at(-1)} ${p[0].toLowerCase()}` : p[0];
    return t || host;
  };
  const fieldsText = (vals) => vals.filter((v) => v.value != null).slice(0, 3).map((v) => `${short(v.field, 3) || 'field'} ${q(v.value, 4)}`).join(', ');

  // Typing that never got sent or saved still says what was entered.
  const flush = (st, agent) => {
    if (!st.pending.size) return;
    const vals = [...st.pending.values()];
    const shown = vals.filter((v) => v.value != null);
    const idx = vals.flatMap((v) => v.lines);
    st.pending.clear();
    if (!shown.length) return emit(`Filled in private details on ${pageName(st)}`, idx, agent);
    emit(vals.length === 1 ? `Entered ${q(shown[0].value)} in ${short(shown[0].field, 4) || 'a field'} on ${pageName(st)}` : `Filled in ${fieldsText(vals)} on ${pageName(st)}`, idx, agent);
  };
  // A form opened for an item ends: the action that opened it says what was sent with it.
  const finishFlow = (st, i, agent) => {
    const f = st.flow;
    st.flow = null;
    f.action.lines.push(...f.fields.flatMap((v) => v.lines), i);
    const with_ = fieldsText(f.fields);
    f.action.text = clampWords(agentSays(`${f.base}${with_ ? ` with ${with_}` : ''}`, agent));
    return f.action;
  };
  const inFlow = (st, r) => st.flow && r.form && (st.flow.form === r.form || (!st.flow.form && (st.flow.form = r.form)));
  // A set of ticked items, and what was done to them.
  const relabel = (sel, agent) => {
    const n = sel.items.length;
    const v = sel.verb || { verb: sel.on ? 'Checked' : 'Unchecked', prep: 'in' };
    const prep = v.prep && v.prep !== 'on' ? v.prep : 'in';
    const list3 = n > 1 ? `: ${sel.items.slice(0, 3).map((x) => q(x, 4)).join(', ')}${n > 3 ? '…' : ''}` : '';
    sel.action.text = clampWords(agentSays(`${say(v, n === 1 ? q(sel.items[0], 8) : `${n}`)} ${prep} ${short(sel.list, 5)}${list3}`, agent));
    return sel.action;
  };
  // A button or Enter that does something with what was typed or ticked.
  const act = (st, v, r, i, agent) => {
    const sel = st.sel;
    st.sel = null;
    if (sel && !st.pending.size && sel.action === out.at(-1)) {
      sel.action.lines.push(i);
      sel.verb = v;
      return relabel(sel, agent);
    }
    const vals = [...st.pending.values()];
    const idx = [...vals.flatMap((x) => x.lines), i];
    const shown = vals.filter((x) => x.value != null).map((x) => x.value);
    st.pending.clear();
    if (v.verb === 'Signed in to') return emit(`Signed in to ${st.page?.host || pageName(st)}`, idx, agent);
    const obj = shown.length ? shown.slice(0, 3).map((x) => q(x)).join(', ') : r.item ? q(r.item, 8) : q(r.name, 4);
    return emit(`${say(v, obj)} ${v.prep || 'on'} ${placeName(st, r)}`, idx, agent, { verbed: v });
  };

  lines.forEach((raw, i) => {
    let l = String(raw).replace(/^\[\+\d+\]\s*/, '');
    const agent = /^\[(Agent|AI)\] /.test(l);
    l = l.replace(/^\[(Agent|AI)\] /, '');
    const st = agent ? actor.agent : actor.user;
    const last = out.at(-1);
    let m;
    if ((m = /^(Opened|Back to) "(.*?)" (\S+)/.exec(l))) {
      flush(st, agent);
      st.flow = null;
      st.sel = null;
      const host = m[3].replace(/\/.*$/, '');
      st.page = { title: titleOf(m[2], host), host };
      const name = short(st.page.title, 7);
      if (st.linkAt === out.length - 1 && last && m[1] === 'Opened') {
        last.lines.push(i); // the page a link led to belongs to the click
        st.linkAt = -1;
        return;
      }
      st.linkAt = -1;
      const site = host.replace(/^www\./, '');
      const text = m[1] === 'Back to' ? `Switched back to ${name}` : `Went to ${name}${name.toLowerCase().includes(site.split('.')[0]) ? '' : ` (${site})`}`;
      if (last && last.browse && last.agent === agent && last.browse.length < 4) {
        if (!last.browse.includes(name)) last.browse.push(name);
        last.lines.push(i);
        last.text = clampWords(`${agent ? 'Agent browsed' : 'Browsed'} ${last.browse.join(', ')}`);
        return;
      }
      emit(text, [i], agent, { browse: [name] });
      return;
    }
    if (/^(Page text|New on the page):/.test(l)) {
      if (last) last.lines.push(i);
      return;
    }
    if (/^Filled in: /.test(l)) return;

    // What an action changed tells what it was about.
    if ((m = /^Result: (.*)$/.exec(l))) {
      const res = m[1];
      const mine = [...out].reverse().find((a) => a.agent === agent);
      if (mine) mine.lines.push(i);
      const names = (s) => [...String(s || '').matchAll(/"(.*?)"/g)].map((x) => x[1]);
      const rm = /removed (\d+) [\w ]+? from [\w ]+? "(.*?)"(?:: ([^;]*))?/.exec(res);
      const upd = /updated [\w ]+? "(.*?)"(?: in [\w ]+? ".*?")?: now shows "(.*?)"/.exec(res);
      const ad = /added (\d+) [\w ]+? to [\w ]+? "(.*?)"(?:: ([^;]*))?/.exec(res);
      if (rm && mine && !mine.sel && !mine.flowOf) {
        const n = +rm[1];
        const items = names(rm[3]);
        const v = mine.verbed || { verb: 'Removed', prep: 'from' };
        const prep = /^(on|in)?$/.test(v.prep || '') ? 'from' : v.prep;
        mine.text = clampWords(agentSays(`${say(v, n === 1 && items[0] ? q(items[0], 8) : `${n}`)} ${prep} ${short(rm[2], 5)}${n > 1 && items.length ? `: ${items.slice(0, 3).map((x) => q(x, 4)).join(', ')}` : ''}`, agent));
      } else if (upd && mine?.flowOf && upd[1].startsWith(mine.flowOf.slice(0, 20)) && !/\(now /.test(mine.text)) {
        const now = `${mine.text} (now ${q(upd[2], 3)})`;
        if (now.split(/\s+/).length <= MAX_WORDS) mine.text = now;
      } else if (ad && mine && !mine.verbed && !mine.sel) {
        const items = names(ad[3]);
        emit(`Added ${+ad[1] === 1 && items[0] ? q(items[0], 8) : ad[1]} to ${short(ad[2], 5)}`, [i], agent);
      }
      return;
    }

    // Ticking things: checkboxes, switches, radio buttons.
    let tick = /^(Checked|Unchecked|Turned on|Turned off|Chose) (.+)$/.exec(l);
    const legacy = /^Set (\w+) "(.*?)"(?: in "(.*?)")? to "(on|off)"$/.exec(l);
    if (legacy) tick = [l, legacy[4] === 'on' ? 'Checked' : 'Unchecked', `checkbox ""${legacy[3] ? ` in "${legacy[3]}"` : ''}`];
    if (tick) {
      const old = /^(\w+) "(.*?)" in "(.*?)"$/.exec(tick[2]); // the previous log format
      const r = old && !tick[2].includes('›') ? { role: old[1], name: '', item: old[2], place: old[3], form: '' } : ref(tick[2]);
      const item = r.item || r.name || 'an item';
      const list = r.place || r.form || pageName(st);
      if (inFlow(st, r)) {
        st.flow.fields.push({ field: r.name || item, value: tick[1] === 'Chose' ? r.name : tick[1].toLowerCase(), lines: [i] });
        return;
      }
      if (!/^(Checked|Unchecked)$/.test(tick[1]) || !r.item) {
        flush(st, agent);
        emit(`${tick[1]} ${q(r.name || item, 6)} in ${short(list, 5)}`, [i], agent);
        return;
      }
      flush(st, agent);
      st.flow = null;
      const on = tick[1] === 'Checked';
      if (st.sel && st.sel.action === last && st.sel.list === list && st.sel.on === on) {
        st.sel.items.push(item);
        st.sel.action.lines.push(i);
      } else {
        st.sel = { items: [item], list, on, verb: null };
        st.sel.action = emit('…', [i], agent, { sel: true });
      }
      relabel(st.sel, agent);
      return;
    }

    if ((m = /^(?:Typed in|Set) (.+?)(?:: | to )"(.*)"$/.exec(l))) {
      const r = ref(m[1]);
      if (last?.carried && m[2].includes(last.carried)) {
        last.lines.push(i); // text pasted from another tab is already told by the paste
        return;
      }
      if (inFlow(st, r)) {
        const f = st.flow.fields.find((x) => x.field === r.name);
        if (f) Object.assign(f, { value: m[2], lines: [...f.lines, i] });
        else st.flow.fields.push({ field: r.name, value: m[2], lines: [i] });
        return;
      }
      const key = `${r.name}|${r.form || r.item}`;
      const prev = st.pending.get(key);
      st.pending.set(key, { field: r.name, value: m[2], lines: [...(prev?.lines || []), i] });
      return;
    }
    if ((m = /^Filled in (.+?) \(private\)$/.exec(l))) {
      const r = ref(m[1]);
      if (inFlow(st, r)) {
        st.flow.fields.push({ field: r.name, value: null, lines: [i] });
        return;
      }
      st.pending.set(`${r.name}|private`, { field: r.name, value: null, lines: [i] });
      return;
    }
    if ((m = /^Pressed Enter in (.+)$/.exec(l))) {
      const r = ref(m[1]);
      if (inFlow(st, r)) return finishFlow(st, i, agent);
      act(st, enterVerb(r.name), r, i, agent);
      return;
    }
    if ((m = /^Pressed key "(.+?)"(?: with (\d+) selected(.*)| on (.*))?$/.exec(l))) {
      flush(st, agent);
      const r = ref(m[4] || m[3] || '');
      const what = m[2] ? `${m[2]} selected` : r.item ? q(r.item, 6) : r.name ? q(r.name, 4) : '';
      emit(`Pressed “${m[1]}”${what ? ` on ${what}` : ''} in ${placeName(st, r)}`, [i], agent, { verbed: { verb: `Used “${m[1]}” on`, prep: 'in' } });
      return;
    }
    if ((m = /^Submitted (.+)$/.exec(l))) {
      const r = ref(m[1]);
      if (inFlow(st, r)) return finishFlow(st, i, agent);
      if (!st.pending.size && last && last.lines.at(-1) >= i - 2) {
        last.lines.push(i); // the click that sent the form already says it
        return;
      }
      act(st, verbOf(r.name) || { verb: 'Submitted', prep: 'on' }, r, i, agent);
      return;
    }
    if ((m = /^(Copied|Cut) "(.*?)"/.exec(l))) {
      st.clip = { text: m[2], page: pageName(st), line: i };
      actor.user.clip = actor.agent.clip = st.clip; // copy and paste are by the same hands, whoever's tab it is
      return;
    }
    if ((m = /^Pasted "(.*?)" into (.+)$/.exec(l))) {
      const r = ref(m[2]);
      const clip = st.clip && m[1].startsWith(st.clip.text.slice(0, 20)) ? st.clip : null;
      const into = `${r.name ? `${q(r.name, 4)} on ` : ''}${pageName(st)}`;
      const a = clip && clip.page !== pageName(st)
        ? emit(`Carried ${q(m[1])} from ${clip.page} to ${into}`, [clip.line, i], agent)
        : emit(`Pasted ${q(m[1])} into ${into}`, [i], agent);
      a.carried = m[1].slice(0, 40);
      return;
    }
    if ((m = /^Clicked (.+?)(?: -> (\S+))?$/.exec(l))) {
      const r = ref(m[1]);
      const v = verbOf(r.name);
      // Inside the form an item's button opened: a sending button ends it, a cancel drops it, the rest is filling in.
      if (inFlow(st, r)) {
        if (v && /^(Dismissed|Went back)$/.test(v.verb)) {
          st.flow.action.lines.push(i);
          st.flow = null;
        } else if (v || r.role === 'button') finishFlow(st, i, agent);
        return;
      }
      if (/^(textbox|searchbox|combobox|input|file input)$/.test(r.role) && !st.pending.size) return; // clicking into a field
      if (r.item && !st.pending.size && !(st.sel && st.sel.action === last)) {
        // A control on an item (a job, an email, a file): the action is on that item, and may open a form for it.
        flush(st, agent);
        st.sel = null;
        const base = `${v ? say(v, q(r.item, 8)) : `Opened ${q(r.item, 8)}`}${r.place ? ` in ${short(r.place, 5)}` : ''}`;
        const a = emit(base, [i], agent, { verbed: v, flowOf: r.item });
        st.flow = { action: a, base, form: null, fields: [] };
        if (!v) st.linkAt = out.length - 1;
        return;
      }
      if (r.role === 'link' && !v) {
        flush(st, agent);
        emit(`Followed ${q(r.name, 6)} from ${pageName(st)}`, [i], agent);
        st.linkAt = out.length - 1;
        return;
      }
      if (v || st.pending.size || (st.sel && st.sel.action === last)) {
        act(st, v || { verb: `Used “${short(r.name, 3)}” on`, prep: 'in' }, r, i, agent);
        return;
      }
      emit(`Opened ${q(r.name, 6)} on ${placeName(st, r)}`, [i], agent, { verbed: null });
      return;
    }
    if (last) last.lines.push(i);
  });
  flush(actor.user, false);
  flush(actor.agent, true);
  return out.map(({ text, lines: idx, agent }) => ({ text, lines: [...new Set(idx)].sort((a, b) => a - b), agent }));
}

// Actions that made something (for naming a task without a model): not browsing, switching or dismissing.
export const productive = (a) => !/^(Agent )?(went to|browsed|switched back|followed|opened|dismissed|moved on|went back)/i.test(a.text);

// While recording, the model narrates lines as they come (narr: { upto, actions }, from /api/narrate); lines after
// the last narration are read here until it catches up.
export function liveActions(lines, narr) {
  const upto = narr?.upto || 0;
  const told = (narr?.actions || []).filter((a) => a.lines?.length);
  if (!told.length) return figurative(lines);
  const rest = figurative(lines).filter((a) => a.lines.at(-1) >= upto).map((a) => ({ ...a, lines: a.lines.filter((i) => i >= upto) }));
  return [...told, ...rest];
}
