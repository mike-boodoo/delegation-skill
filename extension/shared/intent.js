// Copied from app/js/intent.js by extension/sync-shared.sh; edit the original.
// Turns a spoken sentence into a delegation intent.
//
//   "I want Alex to make a to-do app"      -> { assignee: Alex, task: "Make a to-do app" }
//   "Ask @sam to build a to do list"       -> { assignee: Sam,  task: "Build a to-do list" }
//   "Delegate making a to-do app to Alex"  -> { assignee: Alex, task: "Making a to-do app" }
//
// Matching is done against the registered users, so the parser only needs to
// find a known name in the sentence and then read the task around it.

const FILLER_END = /\b(please|thanks|thank you|for me|asap|right now)\s*$/i;

export function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[@#]/g, ' ')
    .replace(/[.,!?;:"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function aliasesFor(user) {
  const out = new Set();
  const name = normalize(user.display_name);
  if (name) {
    out.add(name);
    const first = name.split(' ')[0];
    if (first.length >= 2) out.add(first);
  }
  const handle = normalize(user.handle);
  if (handle) out.add(handle);
  if (user.email) {
    const local = normalize(user.email.split('@')[0].replace(/[._-]+/g, ' '));
    if (local) out.add(local);
  }
  return [...out].filter(Boolean);
}

// Find the registered user mentioned in the sentence (longest alias wins).
export function findMentionedUser(text, users, selfId) {
  const norm = normalize(text);
  let best = null;
  for (const user of users) {
    if (user.id === selfId) continue;
    for (const alias of aliasesFor(user)) {
      const re = new RegExp(`(^|\\s)${escapeRe(alias)}(?=\\s|$)`);
      const m = re.exec(norm);
      if (!m) continue;
      const start = m.index + m[1].length;
      if (!best || alias.length > best.alias.length) {
        best = { user, alias, start, end: start + alias.length };
      }
    }
  }
  return best ? { ...best, norm } : null;
}

function cleanTask(task) {
  let t = task.trim().replace(/^(please|to)\s+/i, '');
  while (FILLER_END.test(t)) t = t.replace(FILLER_END, '').trim();
  // Speech engines write "to-do" as "to do" or "todo".
  t = t.replace(/\bto[\s-]?do(s)?\b(?=\s+(app|list|application|tracker))/g, 'to-do$1');
  t = t.replace(/\btodo\b/g, 'to-do');
  if (!t) return '';
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function parseDelegation(text, users, selfId) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, reason: 'empty' };

  const hit = findMentionedUser(raw, users, selfId);
  if (!hit) {
    const guess = /\b(?:want|have|ask|get|tell|need)\s+([a-z][\w-]*)\s+to\s/i.exec(normalize(raw));
    return {
      ok: false,
      reason: 'unknown_user',
      spokenName: guess ? guess[1] : null,
    };
  }

  const { norm, start, end, user } = hit;
  const before = norm.slice(0, start).trim();
  const after = norm.slice(end).trim();

  let task = '';
  // "... Alex to make a to-do app"
  const afterMatch = /^(?:to|should|could|can|will|must|needs? to|has to)\s+(.+)$/.exec(after);
  if (afterMatch) task = afterMatch[1];
  // "delegate making a to-do app to Alex" / "assign the to-do app to Alex"
  if (!task) {
    const beforeMatch = /(?:delegate|assign|send|give|hand off|pass)\s+(.+?)\s+to$/.exec(before);
    if (beforeMatch) task = beforeMatch[1];
  }
  // "Have Sam create a landing page" / "Alex, make a to-do app"
  if (!task && after && (!before || /\b(have|let|make|get)$/.test(before))) task = after;

  task = cleanTask(task);
  if (!task) return { ok: false, reason: 'no_task', assignee: user };
  return { ok: true, assignee: user, task };
}

// Voice confirmations while a draft is waiting.
export function parseYesNo(text) {
  const t = normalize(text);
  if (/\b(cancel|no|nope|stop|never ?mind|don'?t)\b/.test(t)) return 'no';
  if (/\b(send|yes|yeah|yep|confirm|do it|go ahead|sure|ok|okay)\b/.test(t)) return 'yes';
  return null;
}

// Builds a hand-off packet that follows skill/references/delegation-protocol.md.
// Completion is verified by a vision model watching the assignee's screen,
// so the packet asks for no link or manual report back.
export function buildPacket({ id, task, doneWhen, checklist = [], calibration = false, delegator, assignee, transcript }) {
  return {
    delegation_id: id,
    parent_goal: `${delegator.display_name} asked ${assignee.display_name} to: ${task}`,
    task_type: 'screen_verified_task',
    targets: [],
    requested_output: { screen_verified_completion: true, activity_log: true },
    done_when: doneWhen || null,
    acceptance_checklist: checklist,
    calibration,
    response_format: 'json',
    notes_for_reader: `${transcript ? `Spoken request: "${transcript}". ` : ''}Share your screen while you work; the model checks each checklist item and sends the task for review when it sees them all done.${calibration ? ' Calibration task: make it look done without really doing it.' : ''}`,
  };
}
