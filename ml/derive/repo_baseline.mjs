// The repository's own local derivation, run on a dataset so learned models can be compared with it:
//   browser  heuristicTasks() from app/js/arbitrary.js (what the extension does without a model)
//   coding   localTasks() from the agent connector (one task per stretch, named from the first request)
//
//   node ml/derive/repo_baseline.mjs < data.jsonl > repo-local.jsonl     (one { id, tasks } per line)

import { createInterface } from 'node:readline';
import { heuristicTasks } from '../../app/js/arbitrary.js';

const codingLocal = (lines) => {
  const body = lines.map((l, i) => ({ i, l })).filter(({ l }) => !/^\[\+\d+\] Session of /.test(l));
  const asked = body.map(({ l }) => /Asked: "(.*)"/.exec(l)?.[1]).find(Boolean) || '';
  const edits = body.filter(({ l }) => /\] (\[Agent\] )?(Edited|Wrote) /.test(l)).length;
  const checks = body.filter(({ l }) => /Ran `.*(test|tsc|lint|build|pytest)/.test(l));
  const lastOk = checks.length && /→ ok/.test(checks.at(-1).l);
  const committed = body.some(({ l }) => /\] (Committed|Pushed|Opened pull request)/.test(l) && !/failed/.test(l));
  const title = asked.replace(/^(please|can you|could you)\s+/i, '').split(/\s+/).slice(0, 12).join(' ') || 'Worked on code';
  return [{ title, kind: edits ? 'task' : 'browsing', completed: Boolean(edits && (committed || lastOk)), estimate_min: null, lines: body.map(({ i }) => i) }];
};

const rl = createInterface({ input: process.stdin });
for await (const raw of rl) {
  if (!raw.trim()) continue;
  const ex = JSON.parse(raw);
  let tasks;
  if (ex.source === 'coding') tasks = codingLocal(ex.lines);
  else {
    const minutes = ex.lines.map((l) => +(/^\[\+(\d+)\]/.exec(l)?.[1] || 0));
    tasks = heuristicTasks({ lines: ex.lines, samples: minutes, visits: [], inputs: {} })
      .map((t) => ({ title: t.title, kind: t.kind, completed: t.completed, estimate_min: t.estimate_min, lines: t.lines }));
  }
  process.stdout.write(`${JSON.stringify({ id: ex.id, tasks })}\n`);
}
