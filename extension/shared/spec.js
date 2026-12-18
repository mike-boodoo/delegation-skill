// Copied from app/js/spec.js by extension/sync-shared.sh; edit the original.
// The spec of a delegated task: what "done" means, item by item, and how big it is.
//
//   checklist     3-6 outcomes the judge can verify from the screen, one by one
//   estimate_min  planned effort, which velocity and estimate accuracy are measured against
//   project       the board the task is filed under
//   calibration   a deliberate fake: the assignee is asked to make it LOOK done without doing it,
//                 so we learn how often the judge is fooled
//
// A spec comes from /api/spec (Claude) when the server has a key, otherwise from the
// catalog's "done" text, otherwise from a generic fallback. The delegator can edit it.

import { findKnownTask } from './catalog.js';

const MAX_ITEMS = 8;
let serverSpec; // undefined = not probed yet

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

export function cleanChecklist(items) {
  return (Array.isArray(items) ? items : String(items || '').split('\n'))
    .map((x) => String(x).replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean)
    .map((x) => x.slice(0, 200))
    .slice(0, MAX_ITEMS);
}

// Split a one-sentence "done" description into separately checkable parts.
export function checklistFromDone(done) {
  if (!done) return [];
  const parts = String(done)
    .replace(/\.$/, '')
    .split(/;\s*|,\s+with\s+|\s+with\s+(?=at least|a |an |the |no |every |all |one |two |three )/i)
    .map((p) => p.trim())
    .filter((p) => p.length > 3);
  return cleanChecklist(parts.map(cap));
}

export function localSpec(title) {
  const known = findKnownTask(title);
  if (known) {
    return { checklist: checklistFromDone(known.done), estimate_min: known.min, done_when: known.done, source: 'catalog' };
  }
  return {
    checklist: [`The finished result of “${title}” is visible on screen`, 'It is complete as asked, not a draft, mockup or outline'],
    estimate_min: 60,
    done_when: null,
    source: 'default',
  };
}

// Ask the server for a sharper spec; fall back to the local one.
export async function draftSpec(title, { accessToken } = {}) {
  const fallback = localSpec(title);
  try {
    if (serverSpec === undefined) {
      const r = await fetch('/api/spec');
      serverSpec = r.ok && (await r.json()).configured;
    }
    if (!serverSpec) return fallback;
    const token = await accessToken?.();
    const res = await fetch('/api/spec', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ title, hint: fallback.done_when }),
    });
    if (!res.ok) return fallback;
    const s = await res.json();
    const checklist = cleanChecklist(s.checklist);
    if (!checklist.length) return fallback;
    return {
      checklist,
      estimate_min: clampMin(s.estimate_min) || fallback.estimate_min,
      done_when: fallback.done_when || s.done_when || null,
      source: 'claude',
    };
  } catch {
    serverSpec = false;
    return fallback;
  }
}

export const clampMin = (m) => (Number.isFinite(+m) && +m > 0 ? Math.min(10000, Math.round(+m)) : null);

// Shared form fields for the voice draft and the Ideas "Delegate" modal.
export function specFieldsHtml(spec, { projects = [], esc }) {
  return `
    <div class="spec">
      <label class="field"><span>Checklist — one outcome per line; the judge checks each</span>
        <textarea name="checklist" rows="${Math.max(3, (spec.checklist || []).length + 1)}">${esc((spec.checklist || []).join('\n'))}</textarea>
      </label>
      <div class="spec-row">
        <label class="field"><span>Project</span>
          <input name="project" list="project-list" maxlength="80" value="${esc(spec.project || '')}" placeholder="e.g. Launch" />
          <datalist id="project-list">${projects.map((p) => `<option value="${esc(p)}"></option>`).join('')}</datalist>
        </label>
        <label class="field field-sm"><span>Estimate (min)</span>
          <input name="estimate" type="number" min="1" max="10000" value="${esc(spec.estimate_min || '')}" />
        </label>
      </div>
      <label class="check small"><input type="checkbox" name="calibration" ${spec.calibration ? 'checked' : ''} />
        Calibration task: ask them to fake it, to measure how often the judge is fooled. It doesn’t count toward velocity.</label>
    </div>`;
}

export function readSpecFields(root) {
  const q = (n) => root.querySelector(`[name="${n}"]`);
  return {
    checklist: cleanChecklist(q('checklist')?.value || ''),
    project: (q('project')?.value || '').trim().slice(0, 80) || null,
    estimate_min: clampMin(q('estimate')?.value),
    calibration: Boolean(q('calibration')?.checked),
  };
}
