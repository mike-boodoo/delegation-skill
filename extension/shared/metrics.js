// Copied from app/js/metrics.js by extension/sync-shared.sh; edit the original.
// Velocity and quality metrics, computed from tasks alone (no extra tables).
//
// The unit of velocity is the ESTIMATED HOURS of verified work: a task counts in the
// week its delegator approved it, only if the judge saw it done on screen AND a person
// approved it, and never for calibration (deliberately faked) tasks. That makes the
// number hard to inflate by closing tickets, which is the gap with tools that count
// whatever was dragged to "Done".
//
// Pure functions; runs in the browser and in Node (see the tests in ml/README.md).

const DAY = 864e5;
export const WEEK = 7 * DAY;

const ms = (iso) => (iso ? new Date(iso).getTime() : NaN);
const hours = (a, b) => (ms(b) - ms(a)) / 36e5;

export function median(xs) {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// Monday 00:00 (local time) of the week containing `t`.
export function weekStart(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

// Which board column a task sits in.
export function column(t) {
  if (t.status === 'pending') return 'requested';
  if (t.status === 'accepted') return t.review === 'rejected' || t.review === 'disputed' ? 'rework' : 'progress';
  if (t.status === 'completed') {
    if (t.review === 'approved' || (t.calibration && t.review)) return 'done'; // a recorded calibration is closed
    if (t.review === 'rejected') return 'rework'; // waiting for the assignee to rework or dispute
    return 'review'; // new completion, or a dispute for the delegator to settle
  }
  return 'closed'; // declined, cancelled
}

export const isVerified = (t) => t.status === 'completed' && t.review === 'approved' && !t.calibration;
export const isOpen = (t) => ['requested', 'progress', 'rework', 'review'].includes(column(t)) && !t.calibration;
export const judgeAccepted = (t) => t.status === 'completed' && t.confidence != null; // completed by the judge, not by hand

// Effort credited for a verified task: its estimate, or the measured active time without one.
export const creditHours = (t) =>
  t.estimate_min ? t.estimate_min / 60 : Math.max(0.1, (t.active_seconds || 0) / 3600);

export function computeMetrics(tasks, { now = Date.now(), weeks = 8, window = 4 } = {}) {
  const thisWeek = weekStart(now);
  const span = Math.max(weeks, 2 * window + 1); // enough history for this and the previous window
  const starts = Array.from({ length: span }, (_, i) => thisWeek - (span - 1 - i) * WEEK);
  const verified = tasks.filter(isVerified);

  const weekly = starts.map((start) => {
    const inWeek = verified.filter((t) => {
      const r = ms(t.reviewed_at);
      return r >= start && r < start + WEEK;
    });
    return { start, hours: round(inWeek.reduce((a, t) => a + creditHours(t), 0), 1), count: inWeek.length };
  });

  // Velocity: mean of the last `window` FULL weeks (the current week is still filling up).
  const full = weekly.slice(0, -1);
  const last = full.slice(-window);
  const prev = full.slice(-2 * window, -window);
  const velocity = last.length ? mean(last.map((w) => w.hours)) : null;
  const prevVelocity = prev.length === window ? mean(prev.map((w) => w.hours)) : null;
  const throughput = last.length ? mean(last.map((w) => w.count)) : null;

  const since = starts[span - weeks];
  const recent = verified.filter((t) => ms(t.reviewed_at) >= since);
  const cycle = median(recent.map((t) => hours(t.accepted_at, t.completed_at)));
  const lead = median(recent.map((t) => hours(t.created_at, t.reviewed_at)));
  const estimateRatio = median(recent.filter((t) => t.estimate_min && t.active_seconds)
    .map((t) => t.active_seconds / 60 / t.estimate_min));
  const firstPass = recent.length
    ? recent.filter((t) => !(t.reviews || []).some((r) => r.verdict === 'rejected')).length / recent.length
    : null;

  // Judge vs. human: of the completions the judge made on its own, how many did a person approve?
  const judged = tasks.filter((t) => judgeAccepted(t) && !t.calibration && (t.review === 'approved' || t.review === 'rejected'));
  const agree = judged.filter((t) => t.review === 'approved').length;
  const low = judged.filter((t) => t.low_confidence);
  const calib = tasks.filter((t) => t.calibration && t.status === 'completed');
  const caught = calib.filter((t) => !judgeAccepted(t)).length;

  return {
    weekly: weekly.slice(-weeks),
    velocity: roundOrNull(velocity, 1),
    prevVelocity: roundOrNull(prevVelocity, 1),
    throughput: roundOrNull(throughput, 1),
    cycleHours: roundOrNull(cycle, 1),
    leadHours: roundOrNull(lead, 1),
    estimateRatio: roundOrNull(estimateRatio, 2),
    firstPass: roundOrNull(firstPass, 2),
    judge: {
      n: judged.length,
      agreement: judged.length ? round(agree / judged.length, 2) : null,
      lowN: low.length,
      lowAgreement: low.length ? round(low.filter((t) => t.review === 'approved').length / low.length, 2) : null,
      calibrationN: calib.length,
      fakeCatch: calib.length ? round(caught / calib.length, 2) : null,
    },
    verifiedCount: recent.length,
  };
}

// When will each project's open work be done, at the velocity its assignees have shown?
export function forecast(tasks, { now = Date.now() } = {}) {
  const overall = computeMetrics(tasks, { now }).velocity;
  const byProject = groupBy(tasks.filter((t) => !t.calibration), (t) => t.project || 'No project');
  return Object.entries(byProject).map(([project, list]) => {
    const open = list.filter(isOpen);
    const remaining = open.reduce((a, t) => a + (t.estimate_min ? t.estimate_min / 60 : 1), 0);
    const own = computeMetrics(list, { now }).velocity;
    const v = own || overall;
    const weeksLeft = v ? remaining / v : null;
    return {
      project,
      open: open.length,
      done: list.filter(isVerified).length,
      remainingHours: round(remaining, 1),
      velocity: roundOrNull(v, 1),
      usesOverall: !own && Boolean(overall),
      finish: weeksLeft == null ? null : open.length ? now + weeksLeft * WEEK : now,
    };
  }).sort((a, b) => b.open - a.open || a.project.localeCompare(b.project));
}

export function perPerson(tasks, { now = Date.now() } = {}) {
  const groups = groupBy(tasks, (t) => t.assignee_id);
  return Object.entries(groups).map(([id, list]) => {
    const m = computeMetrics(list, { now });
    return {
      id,
      verified: m.verifiedCount,
      velocity: m.velocity,
      cycleHours: m.cycleHours,
      estimateRatio: m.estimateRatio,
      firstPass: m.firstPass,
      open: list.filter(isOpen).length,
    };
  }).sort((a, b) => (b.velocity || 0) - (a.velocity || 0));
}

function groupBy(xs, key) {
  const out = {};
  for (const x of xs) (out[key(x)] ||= []).push(x);
  return out;
}

function round(x, d) {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}

const roundOrNull = (x, d) => (x == null || !Number.isFinite(x) ? null : round(x, d));
