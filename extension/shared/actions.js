// Copied from app/js/actions.js by extension/sync-shared.sh; edit the original.
// Literal recorder lines -> what they meant. "Typed in input "New item": "Buy milk"" followed by
// "Clicked button "Add"" becomes "Added “Buy milk” to My to-do"; a copy in one tab and a paste in another becomes
// "Carried “$1,240” from Flights to Lisbon to the Trip budget sheet". Each action is at most 25 words, keeps the line
// numbers it came from, and says whether an agent did it.
//
// Used where there is no model (the extension's live transcript, tasks named on the computer) and as the fallback
// when the model's own rewrite (api/_lib/derive-core.js, `actions`) is missing. Shared by the app, the server and the
// extension (copied by extension/sync-shared.sh).

export const MAX_WORDS = 25;

// At most `n` words; longer text ends with "…".
export function clampWords(text, n = MAX_WORDS) {
  const w = String(text || '').trim().split(/\s+/).filter(Boolean);
  return w.length <= n ? w.join(' ') : `${w.slice(0, n).join(' ').replace(/[,;:.]$/, '')}…`;
}

const short = (s, n = 6) => clampWords(String(s || '').replace(/[“”"]/g, ''), n);
const q = (s, n) => `“${short(s, n)}”`;

// The verb a button's label stands for, and how it joins its object ("Added X to the list").
const VERBS = [
  [/^mark(ed)? as read/, 'Marked as read', 'in'], [/^mark(ed)? as unread/, 'Marked as unread', 'in'], [/^archive/, 'Archived', 'in'],
  [/^(move|move to)\b/, 'Moved', 'in'], [/^(label|labels|tag)\b/, 'Labeled', 'in'], [/^snooze/, 'Snoozed', 'in'],
  [/^(report spam|spam|mark as spam)/, 'Reported as spam', 'in'], [/^(select all|check all)/, 'Selected everything', 'in'],
  [/^(add|\+)/, 'Added', 'to'], [/^(create|new|make)/, 'Created', 'in'], [/^save/, 'Saved', 'in'],
  [/^(send|reply|respond)/, 'Sent', 'on'], [/^(post|publish|tweet|share)/, 'Posted', 'on'], [/^comment/, 'Commented', 'on'],
  [/^(search|find|go\b|look up)/, 'Searched for', 'on'], [/^(delete|remove|trash|discard)/, 'Deleted', 'from'],
  [/^(edit|update|change|rename)/, 'Updated', 'on'], [/^(buy|checkout|check out|order|place order|pay|purchase)/, 'Ordered', 'on'],
  [/^(book|reserve)/, 'Booked', 'on'], [/^(sign in|log in|login|continue with)/, 'Signed in to', ''],
  [/^(sign up|register|create account|join)/, 'Signed up on', ''], [/^upload/, 'Uploaded', 'to'], [/^download/, 'Downloaded', 'from'],
  [/^(mark(ed)? (as )?(done|complete)|done|complete|finish|resolve|close issue)/, 'Marked as done', 'in'],
  [/^(approve|accept|confirm|ok\b|yes|agree|mark)/, 'Confirmed', 'on'], [/^(cancel|close|dismiss|no\b|skip)/, 'Dismissed', 'on'],
  [/^(next|continue|proceed)/, 'Moved on', 'in'], [/^(back|previous)/, 'Went back', 'in'], [/^(like|star|favou?rite|upvote|heart)/, 'Liked', 'on'],
  [/^(follow|subscribe)/, 'Followed', 'on'], [/^invite/, 'Invited', 'to'], [/^assign/, 'Assigned', 'on'], [/^(schedule|set up)/, 'Scheduled', 'on'],
  [/^apply/, 'Applied', 'on'], [/^(run|start|play|launch)/, 'Ran', 'on'], [/^merge/, 'Merged', 'on'], [/^commit/, 'Committed', 'to'],
  [/^(copy|duplicate)/, 'Copied', 'on'], [/^(filter|sort)/, 'Filtered', 'on'], [/^(export)/, 'Exported', 'from'], [/^(import)/, 'Imported', 'into'],
  [/^(generate|ask|submit|enter)/, 'Submitted', 'on'],
];
const verbOf = (labelText) => {
  const l = String(labelText || '').toLowerCase().trim();
  const hit = VERBS.find(([re]) => re.test(l));
  return hit ? { verb: hit[1], prep: hit[2] } : null;
};
// What Enter in a field means, from the field's name.
const enterVerb = (field) => (/search|query|find|filter|look|where|destination|location|address|from\b|to\?/i.test(field) ? 'Looked up' : /message|reply|comment|chat|tweet|post|prompt|ask|write/i.test(field) ? 'Sent' : 'Entered');

// "Marked as done" + "the email X" -> "Marked the email X as done".
const say = (verb, obj, agent) => {
  const m = /^(Marked|Reported) as (.+)$/.exec(verb);
  const text = m ? `${m[1]} ${obj} as ${m[2]}` : `${verb} ${obj}`;
  return agent ? `Agent ${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
};

// What the ticked rows are, from the list and the page: emails in an inbox, tasks in a to-do list…
const NOUNS = [
  [/inbox|mail|message|conversation|thread|outlook|unread|spam|starred/i, 'email', 'emails', 'Selected'],
  [/to-?do|task|checklist|reminder|action items|backlog|issues?|follow-?ups?/i, 'task', 'tasks', 'Checked off'],
  [/notification|alert/i, 'notification', 'notifications', 'Selected'],
  [/file|drive|folder|document|photo/i, 'file', 'files', 'Selected'],
  [/order|cart|product/i, 'item', 'items', 'Selected'],
];
const nounFor = (...hints) => {
  // The list's own name first ("Follow-ups" in a mailbox are tasks if named so), then the page's.
  let hit;
  for (const h of hints) if (!hit) hit = NOUNS.find(([re]) => re.test(h || ''));
  return hit ? { one: hit[1], many: hit[2], verb: hit[3] } : { one: 'item', many: 'items', verb: 'Checked' };
};

// "tag "label"[ in "ctx"]" -> { tag, label, ctx }
const target = (s) => {
  const m = /^(\w+) "(.*?)"(?: in "(.*?)")?(?: \(list "(.*?)"\))?/.exec(s || '');
  return m ? { tag: m[1], label: m[2], ctx: m[3] || '', list: m[4] || '' } : { tag: '', label: String(s || ''), ctx: '', list: '' };
};

// lines: the recorder's lines ("[+3] [Agent] Clicked …"). Returns [{ text, lines: [i…], agent }].
export function figurative(lines) {
  const out = [];
  const actor = { user: { page: null, pending: new Map(), clip: null, linkAt: -1 }, agent: { page: null, pending: new Map(), clip: null, linkAt: -1 } };
  const emit = (st, text, idx, agent) => {
    const a = { text: clampWords(agent ? `Agent ${text.charAt(0).toLowerCase()}${text.slice(1)}` : text), lines: idx, agent };
    out.push(a);
    return a;
  };
  const pageName = (st) => (st.page ? short(st.page.title || st.page.host, 7) : 'the page');
  // "Flights to Lisbon - Google Flights" -> "Flights to Lisbon"; "Inbox (3) - Gmail" -> "Gmail inbox"
  const titleOf = (title, host) => {
    let t = String(title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*\(\d+\)/, '').trim();
    const parts = t.split(/\s+[-|·–—]\s+/);
    if (parts.length > 1) t = /^(inbox|home|dashboard|untitled)/i.test(parts[0]) ? `${parts.at(-1)} ${parts[0].toLowerCase()}` : parts[0];
    return t || host;
  };
  // Typing that never got sent or saved still says what was entered.
  const flush = (st, agent) => {
    if (!st.pending.size) return;
    const vals = [...st.pending.values()];
    const shown = vals.filter((v) => v.value != null);
    const idx = vals.flatMap((v) => v.lines);
    if (shown.length) emit(st, `Entered ${shown.slice(0, 3).map((v) => `${q(v.value)}${vals.length > 1 ? ` as ${short(v.field, 3)}` : ''}`).join(', ')}${vals.length === 1 ? ` in ${short(vals[0].field, 4)}` : ''} on ${pageName(st)}`, idx, agent);
    else emit(st, `Filled in private details on ${pageName(st)}`, idx, agent);
    st.pending.clear();
  };
  // A button or Enter that sends what was typed.
  const act = (st, v, labelText, ctx, i, agent) => {
    // A button right after ticking rows acts on those rows: "Archived the 3 selected emails in Inbox".
    const sel = st.sel;
    st.sel = null;
    if (sel && !st.pending.size && sel.action === out.at(-1) && sel.on && v.verb !== 'Submitted') {
      sel.action.lines.push(i);
      const n = sel.items.length;
      const obj = n === 1 ? `the ${sel.noun.one} ${q(sel.items[0], 8)}` : `${n} ${sel.noun.many}`;
      sel.action.text = clampWords(`${say(v.verb, obj, agent)} in ${short(sel.list, 5)}${n > 1 ? `: ${sel.items.slice(0, 3).map((x) => q(x, 4)).join(', ')}${n > 3 ? '…' : ''}` : ''}`);
      return sel.action;
    }
    const vals = [...st.pending.values()];
    const idx = [...vals.flatMap((x) => x.lines), i];
    const shown = vals.filter((x) => x.value != null).map((x) => x.value);
    st.pending.clear();
    if (v.verb === 'Signed in to' || v.verb === 'Signed up on') return emit(st, `${v.verb} ${st.page?.host || pageName(st)}`, idx, agent);
    const what = shown.length ? shown.slice(0, 3).map((x) => q(x)).join(', ') : ctx ? q(ctx) : '';
    const where = ctx && shown.length ? ` ${v.prep || 'on'} ${q(ctx, 5)} on ${pageName(st)}` : ` ${v.prep || 'on'} ${pageName(st)}`;
    return emit(st, `${v.verb}${what ? ` ${what}` : v.verb === 'Moved on' || v.verb === 'Went back' ? '' : ` ${q(labelText, 4)}`}${where}`, idx, agent);
  };

  lines.forEach((raw, i) => {
    let l = String(raw).replace(/^\[\+\d+\]\s*/, '');
    const agent = /^\[(Agent|AI)\] /.test(l);
    l = l.replace(/^\[(Agent|AI)\] /, '');
    const st = agent ? actor.agent : actor.user;
    let m;
    if ((m = /^(Opened|Back to) "(.*?)" (\S+)/.exec(l))) {
      flush(st, agent);
      const host = m[3].replace(/\/.*$/, '');
      const prev = out.at(-1);
      st.page = { title: titleOf(m[2], host), host };
      const name = short(st.page.title, 7);
      // The page a link led to belongs to the click.
      if (st.linkAt === out.length - 1 && prev && m[1] === 'Opened') {
        prev.lines.push(i);
        st.linkAt = -1;
        return;
      }
      st.linkAt = -1;
      const site = host.replace(/^www\./, '');
      const text = m[1] === 'Back to' ? `Switched back to ${name}` : `Went to ${name}${name.toLowerCase().includes(site.split('.')[0]) ? '' : ` (${site})`}`;
      // Several pages in a row with nothing done on them read as one stretch of browsing.
      if (prev && prev.browse && prev.agent === agent && prev.browse.length < 4) {
        if (!prev.browse.includes(name)) prev.browse.push(name);
        prev.lines.push(i);
        prev.text = clampWords(`${agent ? 'Agent browsed' : 'Browsed'} ${prev.browse.join(', ')}`);
        return;
      }
      const a = emit(st, text, [i], agent);
      a.browse = [name];
      return;
    }
    if (/^(Page text|New on the page):/.test(l)) {
      if (out.length) out.at(-1).lines.push(i); // context for the last thing done
      return;
    }
    if (/^Filled in: /.test(l)) return;
    // Ticking rows in a list (or older recordings' "Set input to "on"").
    const legacy = /^Set (\w+) "(.*?)"(?: in "(.*?)")? to "(on|off)"$/.exec(l);
    if ((m = /^(Checked|Unchecked|Turned on|Turned off|Chose) (checkbox|switch|radio) "(.*?)" in "(.*?)"$/.exec(l)) || legacy) {
      const [kindVerb, kind, item, list] = legacy ? [legacy[4] === 'on' ? 'Checked' : 'Unchecked', 'checkbox', legacy[3] || legacy[2] || 'an item', pageName(st)] : [m[1], m[2], m[3], m[4] || pageName(st)];
      flush(st, agent);
      if (kind !== 'checkbox') {
        emit(st, `${kindVerb} ${q(item, 6)} in ${short(list, 5)}`, [i], agent);
        return;
      }
      const noun = nounFor(list, st.page?.title, st.page?.host);
      const on = kindVerb === 'Checked';
      const sel = st.sel;
      if (sel && sel.action === out.at(-1) && sel.list === list && sel.on === on) {
        sel.items.push(item);
        sel.action.lines.push(i);
      } else {
        st.sel = { items: [item], list, noun, on, action: emit(st, 'x', [i], agent) };
      }
      const cur = st.sel;
      const n = cur.items.length;
      const verb = on ? noun.verb : noun.verb === 'Checked off' ? 'Unchecked' : 'Deselected';
      const named = n === 1 && cur.items[0] !== 'an item' ? `the ${noun.one} ${q(cur.items[0], 8)}` : n === 1 ? `${/^[aeiou]/.test(noun.one) ? 'an' : 'a'} ${noun.one}` : `${n} ${noun.many}`;
      const list3 = n > 1 ? `: ${cur.items.slice(0, 3).map((x) => q(x, 4)).join(', ')}${n > 3 ? '…' : ''}` : '';
      cur.action.text = clampWords(`${agent ? `Agent ${verb.toLowerCase()}` : verb} ${named} in ${short(list, 5)}${list3}`);
      return;
    }
    if ((m = /^(?:Typed in|Set) (.+?)(?::| to) "(.*)"$/.exec(l))) {
      const t = target(m[1]);
      const key = t.label + '|' + t.ctx;
      // Text pasted from another tab is already told by the paste.
      const carried = out.at(-1)?.carried;
      if (carried && m[2].includes(carried)) {
        out.at(-1).lines.push(i);
        return;
      }
      if (t.tag === 'select' || /checkbox|radio/.test(t.tag)) {
        emit(st, `Chose ${q(m[2])} for ${q(t.label, 4)} on ${pageName(st)}`, [i], agent);
        return;
      }
      const prev = st.pending.get(key);
      st.pending.set(key, { field: t.label, value: m[2], lines: [...(prev?.lines || []), i] });
      return;
    }
    if ((m = /^Filled in (.+?) \(private\)$/.exec(l))) {
      const t = target(m[1]);
      st.pending.set(t.label + '|private', { field: t.label, value: null, lines: [i] });
      return;
    }
    if ((m = /^Pressed Enter in (.+)$/.exec(l))) {
      const t = target(m[1]);
      act(st, { verb: enterVerb(t.label), prep: 'on' }, t.label, t.ctx, i, agent);
      return;
    }
    if ((m = /^Submitted form (.+)$/.exec(l))) {
      const t = target(m[1]);
      const prev = out.at(-1);
      if (!st.pending.size && prev && prev.lines.at(-1) >= i - 2) {
        prev.lines.push(i); // the click that sent the form already says it
        return;
      }
      act(st, verbOf(t.label) || { verb: 'Submitted', prep: 'on' }, t.label, t.ctx, i, agent);
      return;
    }
    if ((m = /^(Copied|Cut) "(.*?)"/.exec(l))) {
      st.clip = { text: m[2], page: pageName(st), line: i };
      // Copy and paste are by the same hands, whoever's tab it is.
      actor.user.clip = actor.agent.clip = st.clip;
      return;
    }
    if ((m = /^Pasted "(.*?)" into (.+)$/.exec(l))) {
      const t = target(m[2]);
      const clip = st.clip && m[1].startsWith(st.clip.text.slice(0, 20)) ? st.clip : null;
      const into = `${t.label && t.label !== 'the page' ? `${q(t.label, 4)} on ` : ''}${pageName(st)}`;
      const a = clip && clip.page !== pageName(st)
        ? emit(st, `Carried ${q(m[1])} from ${clip.page} to ${into}`, [clip.line, i], agent)
        : emit(st, `Pasted ${q(m[1])} into ${into}`, [i], agent);
      a.carried = m[1].slice(0, 40);
      return;
    }
    if ((m = /^Clicked (.+?)(?: -> (\S+))?$/.exec(l))) {
      const t = target(m[1]);
      const v = verbOf(t.label);
      // A row of a list: an email in the inbox, a task in a to-do list.
      if (t.list && !st.pending.size) {
        const noun = nounFor(t.list, st.page?.title, st.page?.host);
        const item = q(t.ctx || t.label, 8);
        if (v && !(st.sel && st.sel.action === out.at(-1))) {
          st.sel = null;
          out.push({ text: clampWords(`${say(v.verb, `the ${noun.one} ${item}`, agent)} ${!v.prep || v.prep === 'on' ? 'in' : v.prep} ${short(t.list, 5)}`), lines: [i], agent });
          return;
        }
        if (!v) {
          flush(st, agent);
          emit(st, `Opened the ${noun.one} ${item} in ${short(t.list, 5)}`, [i], agent);
          st.linkAt = out.length - 1;
          return;
        }
      }
      if (t.tag === 'a' && !v) {
        flush(st, agent);
        emit(st, `Followed ${q(t.label, 6)} from ${pageName(st)}`, [i], agent);
        st.linkAt = out.length - 1;
        return;
      }
      if (/^input$/.test(t.tag) && !v && !st.pending.size) return; // clicking into a field: the typing tells it
      if (v || st.pending.size) {
        act(st, v || { verb: 'Submitted', prep: 'on' }, t.label, t.ctx, i, agent);
        return;
      }
      emit(st, `Opened ${q(t.ctx || t.label, 6)} on ${pageName(st)}`, [i], agent);
      return;
    }
    if (out.length) out.at(-1).lines.push(i);
  });
  flush(actor.user, false);
  flush(actor.agent, true);
  return out.map(({ text, lines: idx, agent }) => ({ text, lines: [...new Set(idx)].sort((a, b) => a - b), agent }));
}

// Actions that made something (for naming a task without a model): not browsing, switching or dismissing.
export const productive = (a) => !/^(Agent )?(went to|browsed|switched back|followed|opened|dismissed|moved on|went back)/i.test(a.text);
