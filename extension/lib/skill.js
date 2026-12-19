// Recorded work -> an Agent Skill (a folder with SKILL.md) that Claude can use to do it again.
//
// With an account and a model on the site, /api/skill writes it (api/_lib/skill-core.js). Otherwise it is written
// here from the transcript: the kind of task, for any site of that kind, with the item and typed text as inputs. Either way the person gets a
// zip with <name>/SKILL.md, the shape Claude's skill upload (Settings → Capabilities → Skills) and Claude Code
// (~/.claude/skills/) take.

import { api } from './api.js';
import { ref, verbOf } from '../shared/actions.js';

export const skillName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '') || 'recorded-task';
const yaml = (s) => JSON.stringify(String(s).replace(/\s+/g, ' ').trim()); // a JSON string is a valid YAML scalar

// task: { title, sites?, outcome? }; lines: the transcript lines that made it (as the recorder wrote them).
export async function buildSkill(task, lines) {
  const transcript = lines.map((l, i) => `${i + 1}. ${l}`).join('\n');
  let skill;
  let by = 'local';
  try {
    const out = await api('/api/skill', { method: 'POST', body: { title: task.title, transcript, sites: task.sites || [] } });
    skill = { name: out.name, description: out.description, instructions: out.instructions };
    by = out.model || 'model';
  } catch {
    skill = localSkill(task, lines); // signed out, no model on the site, or the site is unreachable
  }
  const md = `---\nname: ${skillName(skill.name)}\ndescription: ${yaml(skill.description)}\n---\n\n${skill.instructions.trim()}\n`;
  return { name: skillName(skill.name), md, by };
}

// Without a model: the kind of task the recording is one run of, written for any site of that kind. The specific
// item acted on (a job, an email) and every value typed or chosen become inputs; steps say what to look for by its
// purpose and label, with the recorded site only as the example.
export function localSkill(task, lines) {
  const inputs = [];
  const steps = [];
  const done = [];
  const sites = [];
  let item = null; // the kind of thing acted on, and where it was listed
  let main = null; // the control that did the task ("Easy Apply" -> apply)
  const addInput = (key, what, example) => {
    if (!inputs.some((x) => x.key === key)) inputs.push({ key, what, example });
    return key;
  };
  let repeats = 1; // the same item steps again (another job, another email): written once, done for each
  let again = false;
  const push = (s) => {
    if (!s || steps.at(-1) === s) return;
    if (/^Find <item>/.test(s) && steps.includes(s)) {
      repeats++;
      again = true;
      return;
    }
    if (again && !/^Open the site/.test(s)) return;
    again = false;
    steps.push(s);
  };
  for (const raw of lines) {
    const l = raw.replace(/^\[\+\d+\]\s*/, '').replace(/^\[(Agent|AI)\]\s*/, '');
    let m;
    if (/^(Page text|New on the page|Filled in):/.test(l)) continue;
    if ((m = /^(?:Opened|Back to) "(.*?)" (\S+)/.exec(l))) {
      const host = m[2].replace(/\/.*$/, '').replace(/^www\./, '');
      if (!sites.includes(host)) {
        sites.push(host);
        push(`Open the site or page where this is done (last time: “${m[1]}” on ${host}). Sign in first if it asks.`);
      }
      continue;
    }
    if ((m = /^Result: (.*)$/.exec(l))) {
      for (const part of m[1].split(/;\s*/)) {
        let x;
        const d = (x = /^removed (\d+) ([\w ]+?) from [\w ]+? "(.*?)"/.exec(part)) ? `The ${x[1] === '1' ? x[2].replace(/s$/, '') : x[2]} acted on leave “${x[3]}”`
          : (x = /^updated [\w ]+? ".*?"(?: in [\w ]+? ".*?")?: now shows "(.*?)"/.exec(part)) ? `The item now shows “${x[1]}” (or the site’s word for it)`
          : (x = /^added \d+ [\w ]+? to [\w ]+? "(.*?)"/.exec(part)) ? `The new entry shows in “${x[1]}”`
          : null;
        if (d && !done.includes(d)) done.push(d);
      }
      continue;
    }
    const tick = /^(Checked|Unchecked|Turned on|Turned off|Chose) (.+)$/.exec(l);
    if (tick) {
      const r = ref(tick[2]);
      if (r.item) {
        item ||= { place: r.place || r.form };
        addInput('<items>', `which ${r.place ? `entries in “${r.place}”` : 'items'} to act on`, r.item);
        push(`In the list${r.place ? ` (last time “${r.place}”)` : ''}, tick the checkbox on each of <items>.`);
      } else push(`${tick[1].replace(/ed$/, '')} “${r.name}”${r.place ? ` in ${r.place}` : ''}.`);
      continue;
    }
    if ((m = /^(?:Typed in|Set) (.+?)(?:: | to )"(.*)"$/.exec(l))) {
      const r = ref(m[1]);
      const field = r.name || r.role || 'field';
      const key = addInput(`<${skillName(field) || `input-${inputs.length + 1}`}>`, `what goes in “${field}”`, m[2]);
      push(`${/combobox|listbox|select/.test(r.role) ? 'Choose' : 'Enter'} ${key} in the field labelled “${field}” or similar${r.form ? ' in the form' : ''}.`);
      continue;
    }
    if ((m = /^Filled in (.+?) \(private\)$/.exec(l))) {
      const r = ref(m[1]);
      push(`Ask the person to fill in “${r.name || 'the private field'}” themselves; never guess it.`);
      continue;
    }
    if ((m = /^Pressed Enter in (.+)$/.exec(l))) {
      push('Press Enter to send it.');
      continue;
    }
    if (/^Submitted /.test(l)) {
      if (!/^Submit|send the form|Press Enter/.test(steps.at(-1) || '')) push('Submit the form.');
      continue;
    }
    if ((m = /^Clicked (.+?)(?: -> \S+)?$/.exec(l))) {
      const r = ref(m[1]);
      const v = verbOf(r.name);
      if (/^(textbox|searchbox|combobox|input)$/.test(r.role)) continue;
      if (v && !/^(Dismissed|Moved on|Went back|Opened|Confirmed|Submitted|Sent)$/.test(v.verb)) main ||= { ...v, place: r.place || item?.place || '' };
      if (r.item) {
        item ||= { place: r.place };
        addInput('<item>', `which ${r.place ? `entry in “${r.place}”` : 'item'} to act on`, r.item);
        push(`Find <item>${r.place ? ` in the list (last time “${r.place}”)` : ''} and use its “${r.name}” ${r.role || 'button'} (the label differs between sites).`);
      } else if (r.form) push(`Use the “${r.name}” ${r.role || 'button'} to send the form.`);
      else push(`Use the “${r.name}” ${r.role || 'button'}${r.place ? ` in ${r.place}` : ''}.`);
    }
  }
  if (repeats > 1) {
    const at = steps.findIndex((x) => /^Find <item>/.test(x));
    steps.push(`Repeat steps ${at + 1}–${steps.length} for each <item> (${repeats} last time).`);
    inputs.find((x) => x.key === '<item>').what += ' (one or more)';
  }
  const loop = repeats > 1 ? null : repeated(steps);
  if (loop) steps.splice(loop.at, steps.length - loop.at, ...loop.block, `Repeat steps ${loop.at + 1}–${loop.at + loop.block.length} for each one (${loop.times} last time).`);
  // The kind of task: the control's verb and the kind of place ("Easy Apply" in "Jobs…" -> apply-to-jobs).
  const STOP = /^(you|your|may|be|in|the|a|an|of|for|to|my|all|new|recent|interested|recommended|suggested|top)$/;
  const placeWord = (main?.place || item?.place || '').toLowerCase().split(/[^a-z]+/).find((w) => w.length > 2 && !STOP.test(w)) || '';
  const title = String(task.title || 'Recorded task').replace(/^(An agent worked on|Worked with an agent on|Worked on) /, '').replace(/[“"][^”"]*[”"]/g, '').replace(/\s+/g, ' ').trim();
  const name = main ? skillName([main.word, main.obj || (placeWord ? main.prep : ''), placeWord].filter(Boolean).join(' ')) : skillName(title.split(/\s+(?:on|at|in|from)\s+/)[0]);
  const kind = name.replace(/-/g, ' ');
  return {
    name,
    description: `Does “${kind}” in a web browser on any site that offers it, not only the one recorded (${sites.join(', ') || 'one site'}). Use when asked to ${kind} or do something like it, here or on a similar site.`,
    instructions: [
      `Goal: ${kind}, on whichever site the person names or uses for this.`,
      '',
      '## Inputs',
      inputs.length ? inputs.map((x) => `- ${x.key}: ${x.what}. Ask the person if you weren’t given it.`).join('\n') : '- None recorded. Ask the person for anything the steps need.',
      '',
      '## Steps',
      steps.slice(0, 60).map((s, i) => `${i + 1}. ${s}`).join('\n') || '1. Open the site and do the task as asked.',
      '',
      '## Done when',
      done.length ? done.map((d) => `- ${d}.`).join('\n') : task.outcome ? `- ${task.outcome}` : '- The page shows the result was saved, sent or submitted.',
      '',
      '## Example',
      `Recorded once${sites.length ? ` on ${sites.join(', ')}` : ''}: ${title}. Other sites name things differently: find buttons and fields by what they do, not by the exact labels above.`,
    ].join('\n'),
  };
}

// The shortest block that, repeated, makes up the steps from some point on (at least twice). Null if none.
function repeated(steps) {
  for (let at = 0; at < steps.length - 1; at++) {
    const rest = steps.slice(at);
    for (let k = 1; k <= rest.length / 2; k++) {
      const block = rest.slice(0, k);
      const times = Math.floor(rest.length / k);
      const tail = rest.slice(times * k);
      if (rest.slice(0, times * k).every((s, i) => s === block[i % k]) && tail.every((s, i) => s === block[i])) return { at, block, times };
    }
  }
  return null;
}

// A zip (stored, no compression) with <name>/SKILL.md.
export function skillZip(name, md) {
  const enc = new TextEncoder();
  const path = enc.encode(`${name}/SKILL.md`);
  const data = enc.encode(md);
  const crc = crc32(data);
  const le = (n, b) => Array.from({ length: b }, (_, i) => (n >>> (8 * i)) & 255);
  const local = [...le(0x04034b50, 4), ...le(20, 2), ...le(0x0800, 2), ...le(0, 2), ...le(0, 2), ...le(0x21, 2), ...le(crc, 4), ...le(data.length, 4), ...le(data.length, 4), ...le(path.length, 2), ...le(0, 2)];
  const central = [...le(0x02014b50, 4), ...le(20, 2), ...le(20, 2), ...le(0x0800, 2), ...le(0, 2), ...le(0, 2), ...le(0x21, 2), ...le(crc, 4), ...le(data.length, 4), ...le(data.length, 4), ...le(path.length, 2), ...le(0, 2), ...le(0, 2), ...le(0, 2), ...le(0, 2), ...le(0, 4), ...le(0, 4)];
  const offset = local.length + path.length + data.length;
  const cdSize = central.length + path.length;
  const end = [...le(0x06054b50, 4), ...le(0, 2), ...le(0, 2), ...le(1, 2), ...le(1, 2), ...le(cdSize, 4), ...le(offset, 4), ...le(0, 2)];
  return new Blob([new Uint8Array(local), path, data, new Uint8Array(central), path, new Uint8Array(end)], { type: 'application/zip' });
}

function crc32(bytes) {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

// Make the skill and hand the person the zip. Returns what was made, for the caller to say so.
export async function downloadSkill(task, lines) {
  const s = await buildSkill(task, lines);
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(skillZip(s.name, s.md)), download: `${s.name}.zip` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return s;
}
