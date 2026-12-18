// Delegation bundles: one JSON file that carries a person's delegation data between devices,
// recorders and sites. It holds their memory (interests), agent card, tasks with their verdict
// traces and reviews, and a velocity summary. Format: portable.md.
//
// Pure: runs in the browser (export, import, demo -> account) and in Node (GET /api/portable?op=bundle).

import { computeMetrics } from './metrics.js';

export const FORMAT = 'delegation-bundle';
export const VERSION = 1;
const TERMINAL = ['completed', 'declined', 'cancelled'];

// Task fields that travel. Not included: the evidence image (large), the hand-off packet
// (rebuilt from these), training frames.
const TASK_FIELDS = [
  'id', 'title', 'transcript', 'done_when', 'checklist', 'project', 'estimate_min', 'calibration',
  'status', 'review', 'reviews', 'activity', 'progress', 'evidence', 'checklist_result', 'trace',
  'active_seconds', 'confidence', 'low_confidence', 'work_method', 'ai_usage', 'integration', 'source',
  'created_at', 'accepted_at', 'completed_at', 'reviewed_at', 'updated_at',
];

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const personOf = (u) => (u ? { id: u.id, display_name: u.display_name, handle: u.handle || null } : null);

export function buildBundle({ person, users = [], tasks = [], memory = null, agent = null, site = '', mode = '', now = Date.now() }) {
  const byId = new Map(users.map((u) => [u.id, u]));
  const mine = tasks.filter((t) => t.delegator_id === person.id || t.assignee_id === person.id);
  const peopleIds = new Set(mine.flatMap((t) => [t.delegator_id, t.assignee_id]).filter((id) => id !== person.id));
  const people = [...peopleIds].map((id) => personOf(byId.get(id)) || t0(id, mine));
  return {
    format: FORMAT,
    version: VERSION,
    exported_at: new Date(now).toISOString(),
    site,
    mode,
    person: { ...personOf(person), email: person.email || null },
    people,
    memory: memory || null,
    agent: agent ? pick(agent, ['handle', 'name', 'description', 'skills', 'accepting', 'listed']) : null,
    tasks: mine.map((t) => ({
      ...pick(t, TASK_FIELDS),
      role: t.delegator_id === person.id ? 'delegator' : 'assignee',
      delegator_id: t.delegator_id,
      assignee_id: t.assignee_id,
      ...(t.imported ? { imported: true } : {}),
    })),
    velocity: {
      as_assignee: computeMetrics(mine.filter((t) => t.assignee_id === person.id), { now }),
      as_delegator: computeMetrics(mine.filter((t) => t.delegator_id === person.id), { now }),
    },
  };
}

// The other person of an imported task, when the exporting site didn't know them by id.
function t0(id, tasks) {
  const t = tasks.find((x) => x.people?.[id]);
  return t ? { id, ...t.people[id] } : { id, display_name: 'Someone', handle: null };
}

// Checks a parsed bundle; throws a readable error.
export function readBundle(b) {
  if (!b || typeof b !== 'object' || b.format !== FORMAT) throw new Error('Not a delegation bundle');
  if (b.version !== VERSION) throw new Error(`Unsupported bundle version ${b.version}`);
  if (!b.person?.id || !Array.isArray(b.tasks)) throw new Error('The bundle is missing its person or tasks');
  if (b.tasks.length > 5000) throw new Error('Too many tasks in one bundle (5000 at most)');
  return b;
}

// Finished tasks in a bundle, as history rows for `me` (open tasks can't continue without the other
// person on this site). `knownUsers` maps people to accounts here by handle when they exist.
export function historyFromBundle(bundle, me, knownUsers = []) {
  const people = new Map((bundle.people || []).map((p) => [p.id, p]));
  const byHandle = new Map(knownUsers.filter((u) => u.handle).map((u) => [u.handle, u]));
  const rows = [];
  let skipped = 0;
  for (const t of bundle.tasks) {
    if (!TERMINAL.includes(t.status) || !t.id) {
      skipped++;
      continue;
    }
    const iAmDelegator = t.role === 'delegator' || t.delegator_id === bundle.person.id;
    const otherId = iAmDelegator ? t.assignee_id : t.delegator_id;
    const other = people.get(otherId) || { id: otherId, display_name: 'Someone', handle: null };
    const here = other.handle && byHandle.get(other.handle);
    const otherHere = here && here.id !== me.id ? here.id : `ext:${String(other.id).slice(0, 60)}`;
    rows.push({
      ...pick(t, TASK_FIELDS),
      id: String(t.id).slice(0, 100),
      delegator_id: iAmDelegator ? me.id : otherHere,
      assignee_id: iAmDelegator ? otherHere : me.id,
      imported: true,
      imported_from: String(bundle.site || bundle.mode || 'bundle').slice(0, 200),
      people: otherHere.startsWith('ext:') ? { [otherHere]: { display_name: other.display_name || 'Someone', handle: other.handle || null } } : {},
    });
  }
  return { rows, skipped };
}

// Demo mode keeps everyone in this browser's localStorage; this turns one demo person's data into
// a bundle, so it can be brought into a real account.
export function demoBundle(demoUser, { users, tasks, memory, agent, site }) {
  return buildBundle({ person: demoUser, users, tasks, memory, agent, site, mode: 'demo' });
}
