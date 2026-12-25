// Run the site's own deriver (api/_lib/derive-core.js, the Claude prompt behind POST /api/derive) over timelines.
// Its answers are silver labels for training (convert.py teacher) and, on labeled sessions, the live model's score
// (evaluate.py --predictions).
//
//   ANTHROPIC_API_KEY=… node ml/derive/teacher.mjs < timelines.jsonl > teacher.jsonl   [--limit N]
//
// Each input line needs { id, lines, source?, minutes? } (any dataset row works). Output: { id, model, tasks }
// with tasks in the dataset format (title, lines, completed, estimate_min, kind, method, category).
// Needs `npm install` at the repository root. Costs one model call per session.

import { createInterface } from 'node:readline';

if (!process.env.ANTHROPIC_API_KEY) {
  process.stderr.write('Set ANTHROPIC_API_KEY: this calls the same model the site uses.\n');
  process.exit(1);
}
const { deriveTasks } = await import('../../api/_lib/derive-core.js');
const limit = Number(process.argv[process.argv.indexOf('--limit') + 1]) || Infinity;

let n = 0;
for await (const raw of createInterface({ input: process.stdin })) {
  if (!raw.trim() || n >= limit) continue;
  const ex = JSON.parse(raw);
  const timeline = ex.lines.map((l, i) => `L${i} ${l}`).join('\n');
  try {
    const out = await deriveTasks({ timeline, minutes: ex.minutes || 30, source: ex.source === 'coding' ? 'coding' : 'browser' });
    const tasks = out.tasks.map((t) => ({ title: t.title, lines: t.lines, completed: t.completed, estimate_min: t.estimate_min, kind: t.kind, method: t.method, category: t.category }));
    process.stdout.write(`${JSON.stringify({ id: ex.id, model: out.model, tasks })}\n`);
    n++;
  } catch (e) {
    process.stderr.write(`${ex.id}: ${e.message}\n`);
  }
}
process.stderr.write(`${n} sessions labeled\n`);
