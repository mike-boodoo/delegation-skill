// "Board" tab: the project-management view.
//
//   Board     kanban columns (Requested, In progress, Rework, Needs review, Done), by project and person
//   Insights  verified velocity, cycle time, estimate accuracy, first-pass yield, judge agreement,
//             per-project finish forecasts and a per-person table
//   Export    every reviewed task as JSONL: the labeled data the judge is evaluated and fine-tuned on
//
// Velocity only counts work the judge saw done on screen AND a person approved (see metrics.js).

import { column, computeMetrics, forecast, perPerson, judgeAccepted, WEEK, weekStart } from './metrics.js';

const COLUMNS = [
  ['requested', 'Requested'],
  ['progress', 'In progress'],
  ['rework', 'Rework'],
  ['review', 'Needs review'],
  ['done', 'Done'],
];

const SERIES = '#338ced'; // single-series bar color for dark surfaces

export function setupBoard(ctx) {
  const { esc, avatar } = ctx;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const ui = { mode: 'board', project: 'all', person: 'all', table: false };

  $$('#board-mode [data-mode]').forEach((b) => (b.onclick = () => {
    ui.mode = b.dataset.mode;
    render();
  }));
  $('#board-project').onchange = (e) => ((ui.project = e.target.value), render());
  $('#board-person').onchange = (e) => ((ui.person = e.target.value), render());
  $('#board-export').onclick = exportLabeled;
  if (ctx.store.addSampleTasks) {
    $('#board-sample').hidden = false;
    $('#board-sample').onclick = toggleSample;
  }

  function scoped() {
    return ctx.tasks().filter((t) =>
      (ui.project === 'all' || (t.project || 'No project') === ui.project) &&
      (ui.person === 'all' || t.assignee_id === ui.person));
  }

  function renderFilters() {
    const tasks = ctx.tasks();
    const projects = [...new Set(tasks.map((t) => t.project || 'No project'))].sort();
    const people = [...new Set(tasks.map((t) => t.assignee_id))].map(ctx.userById);
    if (ui.project !== 'all' && !projects.includes(ui.project)) ui.project = 'all';
    $('#board-project').innerHTML = `<option value="all">All projects</option>` +
      projects.map((p) => `<option ${p === ui.project ? 'selected' : ''}>${esc(p)}</option>`).join('');
    $('#board-person').innerHTML = `<option value="all">Everyone</option>` +
      people.map((u) => `<option value="${esc(u.id)}" ${u.id === ui.person ? 'selected' : ''}>${esc(u.display_name)}</option>`).join('');
    const hasSample = tasks.some((t) => t.sample);
    $('#board-sample').textContent = hasSample ? 'Remove sample history' : 'Load sample history';
    $('#board-sample-note').hidden = !hasSample;
  }

  function render() {
    renderFilters();
    $$('#board-mode [data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === ui.mode));
    $('#board-cols').hidden = ui.mode !== 'board';
    $('#insights').hidden = ui.mode !== 'insights';
    if (ui.mode === 'board') renderBoard();
    else renderInsights();
  }

  // ----------------------------------------------------------------- board
  function renderBoard() {
    const tasks = scoped();
    $('#board-cols').innerHTML = COLUMNS.map(([key, label]) => {
      const list = tasks.filter((t) => column(t) === key)
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      const hours = list.reduce((a, t) => a + (t.estimate_min || 0), 0) / 60;
      return `
        <section class="col col-${key}">
          <header><strong>${label}</strong><span class="muted small">${list.length}${hours ? ` · ${fmtH(hours)}` : ''}</span></header>
          ${list.map(card).join('') || '<p class="muted small empty">Nothing here</p>'}
        </section>`;
    }).join('');
    $$('#board-cols [data-open]').forEach((el) => (el.onclick = () => ctx.openTask(el.dataset.open)));
  }

  function card(t) {
    const who = ctx.userById(t.assignee_id);
    const items = t.checklist || [];
    const met = (t.checklist_result || []).filter((c) => c.met).length;
    const flags = [
      t.calibration ? '<span class="flag flag-cal">Calibration</span>' : '',
      t.low_confidence && column(t) === 'review' ? '<span class="flag flag-low">Low confidence</span>' : '',
      t.review === 'disputed' ? '<span class="flag flag-low">Disputed</span>' : '',
      t.sample ? '<span class="flag">Sample</span>' : '',
    ].join('');
    return `
      <button class="kcard" data-open="${esc(t.id)}">
        <span class="kcard-title">${esc(t.title)}</span>
        ${flags ? `<span class="flags">${flags}</span>` : ''}
        <span class="kcard-meta muted small">
          ${avatar(who)} ${esc(who.display_name.split(' ')[0])}
          ${t.project ? ` · ${esc(t.project)}` : ''}
          ${t.estimate_min ? ` · est ${fmtMin(t.estimate_min)}` : ''}
          ${t.active_seconds ? ` · ${fmtMin(t.active_seconds / 60)} active` : ''}
          ${items.length ? ` · ${met}/${items.length} ✓` : ''}
        </span>
        ${t.status === 'accepted' && t.progress ? `<span class="bar"><span style="width:${Math.max(3, t.progress)}%"></span></span>` : ''}
      </button>`;
  }

  // -------------------------------------------------------------- insights
  function renderInsights() {
    const tasks = scoped();
    const m = computeMetrics(tasks);
    const fc = forecast(tasks);
    const people = perPerson(tasks);
    const delta = m.velocity != null && m.prevVelocity ? (m.velocity - m.prevVelocity) / m.prevVelocity : null;

    $('#insights').innerHTML = `
      <div class="tiles">
        ${tile('Verified velocity', m.velocity == null ? '—' : `${m.velocity} h/wk`,
          delta == null ? 'estimated hours approved per week, last 4 full weeks' : `${delta >= 0 ? '▲' : '▼'} ${Math.abs(Math.round(delta * 100))}% vs previous 4 weeks`)}
        ${tile('Throughput', m.throughput == null ? '—' : `${m.throughput} /wk`, 'verified tasks per week')}
        ${tile('Cycle time', m.cycleHours == null ? '—' : fmtH(m.cycleHours), 'median, accepted → seen done')}
        ${tile('Estimate accuracy', m.estimateRatio == null ? '—' : `${m.estimateRatio}×`, 'median active time ÷ estimate')}
        ${tile('First-pass yield', pct(m.firstPass), 'approved without a rejection')}
        ${tile('Judge agreement', pct(m.judge.agreement), m.judge.n ? `people approved ${Math.round(m.judge.agreement * m.judge.n)} of ${m.judge.n} judge completions` : 'no reviewed completions yet')}
        ${tile('Fakes caught', pct(m.judge.fakeCatch), m.judge.calibrationN ? `of ${m.judge.calibrationN} calibration tasks` : 'no calibration tasks yet')}
      </div>

      <div class="card chart-card">
        <div class="chart-head">
          <div><strong>Verified hours per week</strong>
            <div class="muted small">Estimated hours of work approved each week${ui.project !== 'all' ? ` · ${esc(ui.project)}` : ''}. This week is still in progress.</div></div>
          <button class="btn btn-sm" id="chart-table">${ui.table ? 'Show chart' : 'Show table'}</button>
        </div>
        ${ui.table ? weeklyTable(m.weekly) : barChart(m.weekly)}
      </div>

      <div class="grid-2">
        <div class="card">
          <strong>Forecast by project</strong>
          <p class="muted small">Open estimated hours ÷ the project’s verified velocity (team velocity when the project has none yet).</p>
          ${table(['Project', 'Open', 'Remaining', 'Velocity', 'Done by'], fc.map((f) => [
            esc(f.project), f.open, fmtH(f.remainingHours),
            f.velocity == null ? '—' : `${f.velocity} h/wk${f.usesOverall ? '*' : ''}`,
            f.finish == null ? '<span class="muted">needs history</span>' : f.open ? new Date(f.finish).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : 'Done',
          ]))}
        </div>
        <div class="card">
          <strong>By person</strong>
          <p class="muted small">Last 8 weeks. Estimate accuracy above 1× means work takes longer than planned.</p>
          ${table(['Person', 'Verified', 'Velocity', 'Cycle', 'Est. acc.', 'First pass'], people.map((p) => [
            `${avatar(ctx.userById(p.id))} ${esc(ctx.userById(p.id).display_name)}`,
            p.verified, p.velocity == null ? '—' : `${p.velocity} h/wk`, p.cycleHours == null ? '—' : fmtH(p.cycleHours),
            p.estimateRatio == null ? '—' : `${p.estimateRatio}×`, pct(p.firstPass),
          ]))}
        </div>
      </div>
      <p class="muted small">Low-confidence completions: ${m.judge.lowN}${m.judge.lowAgreement != null ? `, ${pct(m.judge.lowAgreement)} approved` : ''}.
        Calibration tasks are excluded from velocity.</p>`;

    $('#chart-table').onclick = () => ((ui.table = !ui.table), renderInsights());
    bindChartHover();
  }

  function tile(label, value, sub) {
    return `<div class="card tile"><div class="muted small">${label}</div><div class="tile-value">${value}</div><div class="muted small">${sub}</div></div>`;
  }

  function barChart(weekly) {
    // Draw at the container's real width so axis text stays at its CSS size.
    const W = Math.max(300, Math.round(($('#insights')?.clientWidth || 700) - 34)), H = 220, L = 40, R = 8, T = 12, B = 28;
    const max = niceMax(Math.max(1, ...weekly.map((w) => w.hours)));
    const step = (W - L - R) / weekly.length;
    const bw = Math.min(36, step * 0.55);
    const every = step < 48 ? 2 : 1; // thin out week labels on narrow screens
    const y = (v) => T + (H - T - B) * (1 - v / max);
    const ticks = [0, max / 2, max];
    const bars = weekly.map((w, i) => {
      const x = L + step * i + (step - bw) / 2;
      const top = y(w.hours);
      const h = H - B - top;
      const r = Math.min(4, h / 2, bw / 2);
      const path = h > 0
        ? `M${x},${H - B} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${H - B} Z`
        : '';
      const label = new Date(w.start).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const current = i === weekly.length - 1;
      return `
        <g class="bar-g" data-i="${i}">
          <rect class="hit" x="${L + step * i}" y="${T}" width="${step}" height="${H - T - B}" fill="transparent" />
          ${path ? `<path d="${path}" fill="${SERIES}" ${current ? 'fill-opacity="0.55"' : ''} />` : ''}
          ${(weekly.length - 1 - i) % every === 0 ? `<text x="${x + bw / 2}" y="${H - 9}" text-anchor="middle" class="axis">${label}</text>` : ''}
        </g>`;
    }).join('');
    const grid = ticks.map((v) => `
      <line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid" />
      <text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" class="axis">${fmtNum(v)}</text>`).join('');
    chartData = weekly;
    return `
      <div class="chart-wrap">
        <svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Verified hours per week, bar chart">${grid}${bars}</svg>
        <div class="chart-tip" hidden></div>
      </div>`;
  }

  let chartData = [];
  function bindChartHover() {
    const tip = $('#insights .chart-tip');
    if (!tip) return;
    $$('#insights .bar-g').forEach((g) => {
      const show = (e) => {
        const w = chartData[+g.dataset.i];
        const wrap = tip.parentElement.getBoundingClientRect();
        tip.innerHTML = `<strong>Week of ${new Date(w.start).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</strong>
          <div>${fmtNum(w.hours)} verified hours</div><div class="muted">${w.count} task${w.count === 1 ? '' : 's'} approved</div>`;
        tip.hidden = false;
        const x = (e.clientX ?? wrap.left + wrap.width / 2) - wrap.left;
        tip.style.left = Math.min(wrap.width - 160, Math.max(0, x + 12)) + 'px';
        tip.style.top = '8px';
        $$('#insights .bar-g').forEach((o) => o.classList.toggle('dim', o !== g));
      };
      g.addEventListener('mousemove', show);
      g.addEventListener('mouseleave', () => {
        tip.hidden = true;
        $$('#insights .bar-g').forEach((o) => o.classList.remove('dim'));
      });
    });
  }

  function weeklyTable(weekly) {
    return table(['Week of', 'Verified hours', 'Tasks approved'], weekly.map((w) => [
      new Date(w.start).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), fmtNum(w.hours), w.count,
    ]));
  }

  function table(head, rows) {
    if (!rows.length) return '<p class="muted small">No data yet.</p>';
    return `<div class="table-wrap"><table class="data"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }

  // ---------------------------------------------------------------- export
  async function exportLabeled() {
    const rows = [];
    for (const t of ctx.tasks()) {
      if (t.status !== 'completed' || (!t.review && !t.calibration)) continue;
      let frames = [];
      try {
        if (t.training_opt_in) frames = await ctx.store.listFrames(t.id);
      } catch { /* frames are optional */ }
      rows.push(labeledRow(t, frames, ctx.userById));
    }
    if (!rows.length) return ctx.toast('Nothing to export yet', 'Review a completed task (approve or reject) first.');
    const blob = new Blob([rows.map((r) => JSON.stringify(r)).join('\n') + '\n'], { type: 'application/x-ndjson' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `judge-labels-${new Date().toISOString().slice(0, 10)}.jsonl`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    ctx.toast('Exported', `${rows.length} labeled task${rows.length === 1 ? '' : 's'}. See ml/README.md for evaluation and fine-tuning.`);
  }

  // ---------------------------------------------------------------- sample
  async function toggleSample() {
    if (ctx.tasks().some((t) => t.sample)) {
      await ctx.store.removeSampleTasks();
      return ctx.toast('Sample history removed');
    }
    const others = ctx.users().filter((u) => u.id !== ctx.user().id);
    if (!others.length) return ctx.toast('Add a teammate first', 'Open this page in another tab and sign in with a different name.');
    await ctx.store.addSampleTasks(sampleTasks(ctx.user(), others, ctx.newId));
    ctx.toast('Sample history loaded', 'Synthetic tasks over the last 8 weeks, marked “Sample”, so the charts have something to show.');
  }

  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (ui.mode === 'insights' && !ui.table && !$('#insights').closest('.view').hidden) renderInsights();
    }, 150);
  });

  return { render };
}

// One JSONL row: the spec, what the judge said, and what the human said.
// `done` is the ground-truth label: approved and not a calibration fake.
export function labeledRow(t, frames = [], userById = () => null) {
  const rejected = [...(t.reviews || [])].reverse().find((r) => r.verdict === 'rejected');
  return {
    task_id: t.id,
    title: t.title,
    project: t.project || null,
    checklist: t.checklist || [],
    done_when: t.done_when || null,
    estimate_min: t.estimate_min || null,
    calibration: Boolean(t.calibration),
    assignee: t.assignee_id, // an id, not a name: hold-out-by-worker splits need a stable key
    label: {
      done: t.review === 'approved' && !t.calibration,
      review: t.review || null,
      failed_item: rejected?.item ?? null,
      note: rejected?.note || null,
      history: t.reviews || [],
    },
    judge: {
      accepted: judgeAccepted(t),
      confidence: t.confidence ?? null,
      low_confidence: Boolean(t.low_confidence),
      checklist: t.checklist_result || [],
      evidence: t.evidence || null,
    },
    active_seconds: t.active_seconds || 0,
    work_method: t.work_method || null, // manual | ai | ai_assisted
    ai_usage: t.ai_usage || null,
    integration: t.integration || null, // { provider, kind, params }: checked through the service's API
    integration_result: t.integration_state?.result || null,
    timing: { created: t.created_at, accepted: t.accepted_at, completed: t.completed_at, reviewed: t.reviewed_at },
    trace: t.trace || [],
    evidence_image: t.evidence_image || null,
    frames: frames.map((f) => ({ t_ms: f.t_ms, image: f.image })),
    sample: Boolean(t.sample),
  };
}

// Synthetic demo history (clearly marked sample: true).
export function sampleTasks(me, others, newId, now = Date.now()) {
  const titles = [
    ['Launch', 'Write the launch announcement', 45], ['Launch', 'Design the pricing page', 120],
    ['Launch', 'Make a to-do app', 60], ['Launch', 'Build a signup form with validation', 90],
    ['Launch', 'Draft a press release', 60], ['Hiring', 'Write a job description', 40],
    ['Hiring', 'Build an interview scorecard', 45], ['Hiring', 'Set up an onboarding checklist', 60],
    ['Finance', 'Build a monthly budget', 50], ['Finance', 'Make a cash-flow forecast', 120],
    ['Finance', 'Reconcile last month’s expenses', 90],
  ];
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const iso = (t) => new Date(t).toISOString();
  const rows = [];
  for (let w = 8; w >= 0; w--) {
    const n = 2 + Math.floor(rnd() * 3) + (8 - w > 4 ? 1 : 0); // a team that speeds up a little
    for (let k = 0; k < n; k++) {
      const [project, title, est] = titles[Math.floor(rnd() * titles.length)];
      const who = others[Math.floor(rnd() * others.length)];
      const created = weekStart(now) - w * WEEK + rnd() * 4 * 864e5;
      if (created > now - 36e5) continue;
      const accepted = created + rnd() * 6 * 36e5;
      const active = est * 60 * (0.7 + rnd() * 0.9);
      const completed = accepted + active * 1000 + rnd() * 20 * 36e5;
      const calibration = rnd() < 0.08;
      const judgeFooled = calibration && rnd() < 0.3;
      const rejectedOnce = !calibration && rnd() < 0.15;
      const reviewed = completed + rnd() * 10 * 36e5;
      const open = reviewed > now;
      const status = open ? (completed > now ? (accepted > now ? 'pending' : 'accepted') : 'completed') : 'completed';
      const review = status !== 'completed' || open ? null : calibration ? 'rejected' : 'approved';
      const lowConf = !calibration && rnd() < 0.12;
      const checklist = ['The finished result is visible on screen', 'It works when tried', 'Nothing is left as a placeholder'];
      rows.push({
        id: newId(), sample: true, delegator_id: me.id, assignee_id: who.id, title, project, transcript: null,
        packet: null, done_when: null, checklist, estimate_min: est, calibration,
        status, activity: status === 'accepted' ? 'Working on it' : null, progress: status === 'accepted' ? 40 : status === 'completed' ? 100 : 0,
        evidence: status === 'completed' ? 'Sample data' : null, evidence_image: null,
        checklist_result: status === 'completed' ? checklist.map(() => ({ met: true, evidence: 'Sample data' })) : null,
        trace: [], active_seconds: status === 'pending' ? 0 : Math.round(active),
        confidence: status === 'completed' && (!calibration || judgeFooled) ? (lowConf ? 0.62 : 0.8 + rnd() * 0.15) : null,
        low_confidence: status === 'completed' && lowConf, training_opt_in: false,
        review,
        reviews: [
          ...(rejectedOnce && review ? [{ at: iso(reviewed - 864e5), by: me.id, verdict: 'rejected', item: 1, note: 'Sample rejection' }] : []),
          ...(review ? [{ at: iso(reviewed), by: me.id, verdict: review, item: null, note: null }] : []),
        ],
        created_at: iso(created), updated_at: iso(Math.min(now, reviewed)),
        accepted_at: status === 'pending' ? null : iso(accepted),
        completed_at: status === 'completed' ? iso(completed) : null,
        reviewed_at: review ? iso(reviewed) : null,
      });
    }
  }
  return rows;
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const fmtNum = (v) => (Math.round(v * 10) / 10).toLocaleString();
const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
export const fmtMin = (m) => (m >= 90 ? `${Math.round(m / 6) / 10}h` : `${Math.max(1, Math.round(m))}m`);
const fmtH = (h) => (h < 1.5 ? `${Math.round(h * 60)}m` : h < 48 ? `${Math.round(h * 10) / 10}h` : `${Math.round(h / 2.4) / 10}d`);
