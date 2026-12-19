// Recorded work -> an Agent Skill (a folder with SKILL.md) that Claude can use to do it again.
//
// With an account and a model on the site, /api/skill writes it (api/_lib/skill-core.js). Otherwise it is written
// here from the transcript: the steps as recorded, with typed text turned into inputs. Either way the person gets a
// zip with <name>/SKILL.md, the shape Claude's skill upload (Settings → Capabilities → Skills) and Claude Code
// (~/.claude/skills/) take.

import { api } from './api.js';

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

// Without a model: the recorded steps, cleaned up, with what was typed turned into inputs.
export function localSkill(task, lines) {
  const inputs = [];
  const steps = [];
  let last = '';
  for (const raw of lines) {
    let l = raw.replace(/^\[\+\d+\]\s*/, '').replace(/^\[(Agent|AI)\]\s*/, '');
    if (/^(Page text|New on the page):/.test(l)) continue;
    const open = /^Opened "(.*)" (\S+)/.exec(l);
    if (open) l = `Open ${open[2].replace(/ \(.*$/, '')}${open[1] ? ` (“${open[1]}”)` : ''}`;
    const typed = /^Typed in (\w+) "(.*?)": "(.*)"$/.exec(l) || /^Set (\w+) "(.*?)" to "(.*)"$/.exec(l);
    if (typed) {
      const field = typed[2] || typed[1];
      const key = `<${skillName(field) || `input-${inputs.length + 1}`}>`;
      if (!inputs.some((x) => x.key === key)) inputs.push({ key, field, example: typed[3] });
      l = `Enter ${key} in the “${field}” ${typed[1]}`;
    }
    l = l.replace(/^Clicked (\w+) "(.*)"$/, 'Click the “$2” $1').replace(/^Submitted form .*$/, 'Submit the form');
    if (/^Filled in:/.test(l) || l === last) continue;
    if (/^Open /.test(l) && steps.includes(l)) continue; // back on a page already opened
    steps.push(l);
    last = l;
  }
  // The same few steps over and over (one per item): write them once, and say to repeat them.
  const loop = repeated(steps);
  if (loop) steps.splice(loop.at, steps.length - loop.at, ...loop.block, `Repeat steps ${loop.at + 1}–${loop.at + loop.block.length} for each item (${loop.times} last time).`);
  const title = String(task.title || 'Recorded task').replace(/^(An agent worked on|Worked with an agent on|Worked on) /, '');
  const sites = (task.sites || []).join(', ');
  return {
    name: skillName(title),
    description: `Repeats a task done before in the browser${sites ? ` on ${sites}` : ''}: “${title}”, following the steps recorded then. Use when asked to do this again or something like it.`,
    instructions: [
      `Goal: ${title}${task.outcome ? ` (last time: ${task.outcome})` : ''}.`,
      '',
      '## Inputs',
      inputs.length ? inputs.map((x) => `- ${x.key}: what goes in “${x.field}”. Ask the person if you weren’t given it.`).join('\n') : '- None recorded. Ask the person for anything the steps need.',
      '',
      '## Steps',
      steps.slice(0, 60).map((s, i) => `${i + 1}. ${s}`).join('\n') || '1. Open the site and do the task as asked.',
      '',
      '## Done when',
      task.outcome ? `- ${task.outcome}` : '- The page shows the result was saved, sent or submitted.',
      '',
      'These steps were recorded from one run. Find buttons and fields by their labels; the page may have changed since.',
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
