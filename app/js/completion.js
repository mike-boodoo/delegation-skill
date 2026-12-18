// When is a task done? The completion rule, shared by every way of watching the work:
// the built-in browser, the cloud browser, a shared screen, and recorders outside the app
// (an OS-level screen recorder reporting through /api/observe).
//
// The rule reads the task's saved trace (its verdict history), not a counter in memory, so
// it carries over: a "done" verdict seen by one recorder is confirmed by the next one, on
// another device or after a reload.
//
// Rules (every checklist item must be met in each counted verdict):
//   - confidence >= 0.7 on two verdicts in a row, or >= 0.92 once     -> complete
//   - 0.5 <= confidence < 0.7 on three verdicts in a row             -> complete, flagged
//     low_confidence so the delegator's review is the deciding label
// Verdicts more than 30 minutes apart don't count as "in a row".
//
// Pure: runs in the browser and in Node (api/portable.js).

export const RULES = { confident: 0.7, sure: 0.92, unsure: 0.5, confirm: 2, confirmUnsure: 3, gapMs: 30 * 60e3, maxTrace: 200 };

// One trace entry for a verdict. `source` says what saw it: browser, cloud, screen, os, …
export function traceEntry(verdict, checklistLength, t = Date.now(), source = null) {
  const results = Array.isArray(verdict.checklist) ? verdict.checklist : [];
  // A judge that returns no per-item results is judged on its overall verdict alone.
  const allMet = !checklistLength || !results.length || (results.length === checklistLength && results.every((c) => c.met));
  const confidence = Math.max(0, Math.min(1, Number(verdict.confidence) || 0));
  return {
    t: new Date(t).toISOString(),
    activity: String(verdict.activity || '').slice(0, 160),
    progress: Math.max(0, Math.min(100, Math.round(Number(verdict.progress) || 0))),
    completed: Boolean(verdict.completed) && allMet,
    confidence: Math.round(confidence * 100) / 100,
    met: results.map((c) => (c.met ? 1 : 0)),
    ...(source ? { src: String(source).slice(0, 20) } : {}),
  };
}

// Streaks at the end of the trace.
export function streaks(trace = []) {
  let streak = 0;
  let lowStreak = 0;
  let countingHigh = true;
  let countingLow = true;
  for (let i = trace.length - 1; i >= 0 && (countingHigh || countingLow); i--) {
    const e = trace[i];
    const next = trace[i + 1];
    if (next && Date.parse(next.t) - Date.parse(e.t) > RULES.gapMs) break;
    const high = e.completed && e.confidence >= RULES.confident;
    const low = e.completed && !high && e.confidence >= RULES.unsure;
    if (countingHigh && high) streak++;
    else countingHigh = false;
    if (countingLow && low) lowStreak++;
    else countingLow = false;
  }
  return { streak, lowStreak };
}

// Adds a verdict to the trace (in place) and decides whether the task is now done.
export function applyVerdict(trace, verdict, { checklistLength = 0, t = Date.now(), source = null } = {}) {
  const entry = traceEntry(verdict, checklistLength, t, source);
  trace.push(entry);
  if (trace.length > RULES.maxTrace) trace.splice(0, trace.length - RULES.maxTrace);
  const { streak, lowStreak } = streaks(trace);
  const confident = entry.completed && entry.confidence >= RULES.confident;
  const finished = streak >= RULES.confirm || (confident && entry.confidence >= RULES.sure) || lowStreak >= RULES.confirmUnsure;
  return { entry, streak, lowStreak, finished, lowConfidence: !confident, unsure: lowStreak > 0 };
}
