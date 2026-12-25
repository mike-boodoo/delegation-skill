#!/usr/bin/env node
// Delegation Skill connector for coding agents (Claude Code, Codex, Cursor, Windsurf and others that speak MCP).
//
// Two jobs, on the person's own computer:
//   1. Delegated tasks: an MCP server (`mcp`) gives their agents tools to see the tasks delegated to them, accept one,
//      report progress and finish it with evidence (tests, diff, commit). The site's model judges it like any other.
//   2. Agent velocity: what their agents did (prompts, edits, commands and how they ended, commits) is read from the
//      agents' own session logs, cut into stretches, and sent to the site's /api/derive, which returns the tasks it
//      shows and who did them. Those tasks are saved with the account as arbitrary tasks, so velocity counts them.
//
//   node delegation-agent.mjs init [--site URL] [--days 14]   sign in with a code, set up the agents found, read past days
//   node delegation-agent.mjs status | sync [--days N] | pause | resume | exclude <folder> | prompts on|off
//   node delegation-agent.mjs export [--days 14] [--out timelines.jsonl]   timelines for ml/derive, kept on this computer
//   node delegation-agent.mjs uninstall | logout
//   node delegation-agent.mjs mcp     (run by the agents)       node delegation-agent.mjs hook   (run by Claude Code)
//
// Node 18 or later, no packages. State is in ~/.delegation (readable only by you). Code never leaves the computer:
// only file names, line counts, commands (cut to 120 characters, keys removed) and how they ended, commit messages,
// and what was asked (cut to 200 characters; `prompts off` sends only its length).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.0';
const DEFAULT_SITE = 'https://delegation-skill.vercel.app';
const HOME = process.env.DELEGATION_HOME || path.join(os.homedir(), '.delegation');
const STATE = path.join(HOME, 'state.json');
const SELF = path.join(HOME, 'delegation-agent.mjs');
const LOCK = path.join(HOME, 'sync.lock');
const WORK_LOG = path.join(HOME, 'reported.jsonl'); // what agents without a readable log report through log_work
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const CODEX = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

const GAP_MS = 15 * 60e3; // a pause this long ends a stretch
const STRETCH_MAX_MS = 60 * 60e3; // and no stretch is longer
const COUNT_GAP_S = 120; // at most this much of any gap between two events counts as working
const MAX_TIMELINE = 22000;

// ---------- state ----------

const load = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch {
    return { site: DEFAULT_SITE, paused: false, prompts: true, exclude: [], done: {}, ended: {}, since: 0 };
  }
};
const save = (s) => {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const tmp = `${STATE}.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, STATE);
};
const say = (...a) => process.stderr.write(`${a.join(' ')}\n`);
const fail = (status, message) => Object.assign(new Error(message), { status });

// ---------- the site ----------

async function token(s) {
  if (!s.session) throw fail(401, 'Not signed in: run `node ~/.delegation/delegation-agent.mjs init`');
  if (s.session.expires_at - 60 > Date.now() / 1000) return s.session.access_token;
  const r = await fetch(`${s.supabase_url}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: s.anon_key, 'content-type': 'application/json' },
    body: JSON.stringify({ refresh_token: s.session.refresh_token }),
  });
  if (!r.ok) throw fail(401, 'The sign-in ended: run `init` again');
  const d = await r.json();
  const fresh = load(); // another process may have refreshed meanwhile
  fresh.session = { ...s.session, access_token: d.access_token, refresh_token: d.refresh_token, expires_at: Math.floor(Date.now() / 1000) + (d.expires_in || 3600) };
  save(fresh);
  Object.assign(s, { session: fresh.session });
  return d.access_token;
}

async function api(s, method, p, body) {
  const r = await fetch(`${s.site}${p}`, {
    method,
    headers: { authorization: `Bearer ${await token(s)}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw fail(r.status, out.error || `The site answered ${r.status}`);
  return out;
}

async function rest(s, p, { method = 'GET', body, prefer } = {}) {
  const r = await fetch(`${s.supabase_url}/rest/v1/${p}`, {
    method,
    headers: { apikey: s.anon_key, authorization: `Bearer ${await token(s)}`, 'content-type': 'application/json', ...(prefer ? { prefer } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw fail(r.status, `Database error ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function login(s) {
  const r = await fetch(`${s.site}/api/device/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `Coding agents on ${os.hostname()}`.slice(0, 80) }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Couldn’t start sign-in (${r.status})`);
  say(`\nTo connect, open this link where you're signed in and allow the code ${d.user_code}:\n  ${d.verification_uri_complete}\n`);
  openUrl(d.verification_uri_complete);
  const until = Date.now() + (d.expires_in || 600) * 1000;
  while (Date.now() < until) {
    await new Promise((res) => setTimeout(res, (d.interval || 5) * 1000));
    const p = await fetch(`${s.site}/api/device/poll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: d.device_code }) });
    const o = await p.json().catch(() => ({}));
    if (!p.ok && p.status !== 428) throw new Error(o.error || `Sign-in failed (${p.status})`);
    if (o.status === 'approved') {
      Object.assign(s, {
        supabase_url: o.supabase_url,
        anon_key: o.supabase_anon_key,
        session: { access_token: o.session.access_token, refresh_token: o.session.refresh_token, expires_at: Math.floor(Date.now() / 1000) + (o.session.expires_in || 3600), user: { id: o.session.user?.id, email: o.session.user?.email } },
      });
      save(s);
      return;
    }
    if (o.status && o.status !== 'pending') throw new Error(`Sign-in ${o.status}`);
  }
  throw new Error('The code expired: run init again');
}

function openUrl(url) {
  const cmd = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {}
}

// ---------- setting up the agents ----------

const SKILL_MD = `---
name: delegated-tasks
description: "Checks for and works on tasks people delegated to you through Delegation Skill, and reports them done with evidence. Use at the start of a session, when the person asks what's been delegated or assigned to them, or when they mention a delegated task."
---

The person uses Delegation Skill: other people (or their agents) delegate tasks to them, and their own coding work is
measured as velocity. The \`delegation\` MCP server connects you to it.

## Delegated tasks
1. Call \`my_tasks\` to see tasks delegated to the person: each has a title, a "done when" line and a checklist.
2. Before working on a pending one, ask the person, then call \`accept_task\`.
3. Do the work. Call \`report_progress\` with a short summary at meaningful points (tests written, bug found).
4. When every checklist item is met, call \`finish_task\` with evidence: test output, the build result, the commit or
   pull request, what changed. A model judges it against the checklist; if it says something isn't met, fix that and
   call \`finish_task\` again. The person who delegated then reviews it.

## Velocity
Your work is recorded from your session log automatically; you don't need to do anything. If your session isn't
recorded (you're not Claude Code or Codex), call \`log_work\` with a one-line summary after each piece of work.
`;

const which = (bin) => {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : null;
};
const readJson = (f, d = {}) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return d;
  }
};
const writeJson = (f, o) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  if (fs.existsSync(f) && !fs.existsSync(`${f}.before-delegation`)) fs.copyFileSync(f, `${f}.before-delegation`);
  fs.writeFileSync(f, `${JSON.stringify(o, null, 2)}\n`);
};
const MCP_ENTRY = () => ({ command: process.execPath, args: [SELF, 'mcp'] });
const HOOK_CMD = () => `"${process.execPath}" "${SELF}" hook`;
const ours = (h) => JSON.stringify(h).includes('delegation-agent.mjs');

function setupClaude() {
  if (!fs.existsSync(CLAUDE) && !which('claude')) return null;
  const done = [];
  // MCP server, for every project (user scope).
  let viaCli = false;
  if (which('claude')) {
    spawnSync('claude', ['mcp', 'remove', '--scope', 'user', 'delegation'], { stdio: 'ignore' });
    viaCli = spawnSync('claude', ['mcp', 'add', '--scope', 'user', 'delegation', '--', process.execPath, SELF, 'mcp'], { stdio: 'ignore' }).status === 0;
  }
  if (!viaCli) {
    const f = path.join(os.homedir(), '.claude.json');
    const c = readJson(f);
    c.mcpServers = { ...(c.mcpServers || {}), delegation: { type: 'stdio', ...MCP_ENTRY() } };
    writeJson(f, c);
  }
  done.push('MCP server');
  // Hooks: when a session ends or the agent stops, read its log soon.
  const sf = path.join(CLAUDE, 'settings.json');
  const st = readJson(sf);
  st.hooks ||= {};
  for (const ev of ['SessionEnd', 'Stop']) {
    st.hooks[ev] = [...(st.hooks[ev] || []).filter((h) => !ours(h)), { hooks: [{ type: 'command', command: HOOK_CMD(), timeout: 10 }] }];
  }
  writeJson(sf, st);
  done.push('hooks');
  const skill = path.join(CLAUDE, 'skills', 'delegated-tasks', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, SKILL_MD);
  done.push('skill');
  return done;
}

function setupCodex() {
  if (!fs.existsSync(CODEX) && !which('codex')) return null;
  const f = path.join(CODEX, 'config.toml');
  let t = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  if (t && !fs.existsSync(`${f}.before-delegation`)) fs.copyFileSync(f, `${f}.before-delegation`);
  t = t.replace(/\n?\[mcp_servers\.delegation\]\n(?:(?!\[)[^\n]*(?:\n|$))*/g, '');
  t = `${t.trimEnd()}\n\n[mcp_servers.delegation]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(SELF)}, "mcp"]\n`;
  fs.mkdirSync(CODEX, { recursive: true });
  fs.writeFileSync(f, t.trimStart());
  return ['MCP server'];
}

function setupJsonMcp(dir, file) {
  if (!fs.existsSync(dir)) return null;
  const f = path.join(dir, file);
  const c = readJson(f);
  c.mcpServers = { ...(c.mcpServers || {}), delegation: MCP_ENTRY() };
  writeJson(f, c);
  return ['MCP server'];
}

const AGENTS = [
  ['Claude Code', setupClaude],
  ['Codex', setupCodex],
  ['Cursor', () => setupJsonMcp(path.join(os.homedir(), '.cursor'), 'mcp.json')],
  ['Windsurf', () => setupJsonMcp(path.join(os.homedir(), '.codeium', 'windsurf'), 'mcp_config.json')],
];

function uninstall() {
  const sf = path.join(CLAUDE, 'settings.json');
  if (fs.existsSync(sf)) {
    const st = readJson(sf);
    for (const ev of Object.keys(st.hooks || {})) {
      st.hooks[ev] = st.hooks[ev].filter((h) => !ours(h));
      if (!st.hooks[ev].length) delete st.hooks[ev];
    }
    writeJson(sf, st);
  }
  if (which('claude')) spawnSync('claude', ['mcp', 'remove', '--scope', 'user', 'delegation'], { stdio: 'ignore' });
  for (const f of [path.join(os.homedir(), '.claude.json'), path.join(os.homedir(), '.cursor', 'mcp.json'), path.join(os.homedir(), '.codeium', 'windsurf', 'mcp_config.json')]) {
    if (!fs.existsSync(f)) continue;
    const c = readJson(f);
    if (c.mcpServers?.delegation) {
      delete c.mcpServers.delegation;
      writeJson(f, c);
    }
  }
  const cf = path.join(CODEX, 'config.toml');
  if (fs.existsSync(cf)) fs.writeFileSync(cf, fs.readFileSync(cf, 'utf8').replace(/\n?\[mcp_servers\.delegation\]\n(?:(?!\[)[^\n]*(?:\n|$))*/g, '\n'));
  fs.rmSync(path.join(CLAUDE, 'skills', 'delegated-tasks'), { recursive: true, force: true });
}

// ---------- reading what agents did ----------

const short = (t, n = 200) => {
  const x = String(t || '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};
// Commands can carry keys: values of anything named like one, bearer tokens and long random strings go.
const redact = (t) => String(t || '')
  .replace(/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|AUTH|CREDENTIAL)[A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, '$1=…')
  .replace(/(-H\s*["']?authorization:\s*\w+\s+)[^"'\s]+/gi, '$1…')
  .replace(/(--?(?:password|token|api-key|key|secret)[= ])\S+/gi, '$1…')
  .replace(/\b(?:sk|pk|ghp|gho|ghs|xox[bp]|AKIA|dsk)[-_A-Za-z0-9]{12,}|\b[A-Za-z0-9+/_-]{32,}={0,2}/g, '…');
const countLines = (t) => (t ? String(t).split('\n').length : 0);
const rel = (p, cwd) => {
  if (!p) return '?';
  const r = cwd && path.isAbsolute(p) ? path.relative(cwd, p) : p;
  return r && !r.startsWith('..') ? r : path.basename(p);
};
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('\n') : '');
const CHECK = /\b(test|tests|jest|vitest|pytest|mocha|playwright|cargo (test|build|check)|go (test|build|vet)|tsc|eslint|lint|build|mvn|gradle|make|rspec|phpunit|dotnet (test|build))\b/;
// The line that says how a test or build ended, if there is one.
function outcomeOf(out, failed) {
  const t = String(out || '');
  failed ||= /\b[1-9]\d* (failed|failing|errors?)\b|^FAIL\b|Build failed/im.test(t);
  const m = /(\d+ (?:passed|failed|passing|failing|tests? (?:passed|failed))[^\n]{0,60})|(Tests?:[^\n]{0,80})|(error TS\d+[^\n]{0,60})|(\bFAIL\b[^\n]{0,60})|(Build (?:succeeded|failed)[^\n]{0,40})|(\d+ errors?\b[^\n]{0,40})/i.exec(t);
  return `${failed ? 'failed' : 'ok'}${m ? `: ${short(redact(m[0]), 90)}` : ''}`;
}
function commandLine(cmd, out, failed) {
  const c = short(redact(cmd), 120);
  const msg = /git commit\b[^]*?-[a-zA-Z]*m\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd);
  if (msg) return `Committed "${short(msg[1] || msg[2] || msg[3], 100)}"${failed ? ' (failed)' : ''}`;
  if (/\bgit push\b/.test(cmd)) return `Pushed${failed ? ' (failed)' : ''}`;
  if (/\bgh pr create\b/.test(cmd)) return `Opened pull request${failed ? ' (failed)' : ''}`;
  return `Ran \`${c}\` → ${CHECK.test(cmd) ? outcomeOf(out, failed) : failed ? 'failed' : 'ok'}`;
}

// Claude Code: ~/.claude/projects/<project>/<session>.jsonl
function readClaude(file, prompts) {
  const events = [];
  const calls = new Map();
  let cwd = null;
  let sessionId = path.basename(file, '.jsonl');
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    if (e.isSidechain || e.isMeta) continue;
    const t = Date.parse(e.timestamp);
    if (!t) continue;
    cwd = e.cwd || cwd;
    sessionId = e.sessionId || sessionId;
    const content = e.message?.content;
    if (e.type === 'user') {
      if (typeof content === 'string' || (Array.isArray(content) && content.some((b) => b.type === 'text'))) {
        const text = typeof content === 'string' ? content : content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        if (!text.trim() || /^<(local-command|command-|system-reminder|user-memory)/.test(text.trim()) || /^\[Request interrupted/.test(text)) continue;
        events.push({ t, who: 'user', words: text.split(/\s+/).length, line: prompts ? `Asked: "${short(text)}"` : `Asked something (${text.split(/\s+/).length} words)` });
      }
      for (const b of Array.isArray(content) ? content : []) {
        if (b.type !== 'tool_result') continue;
        const c = calls.get(b.tool_use_id);
        if (!c) continue;
        c.done(textOf(b.content), Boolean(b.is_error), t);
      }
    } else if (e.type === 'assistant') {
      for (const b of Array.isArray(content) ? content : []) {
        if (b.type !== 'tool_use') continue;
        const ev = toolEvent(b.name, b.input || {}, cwd, t);
        if (!ev) continue;
        events.push(ev);
        calls.set(b.id, ev);
      }
    }
  }
  return { id: `cc-${sessionId}`, agent: 'Claude Code', cwd, events: finish(events) };
}

function toolEvent(name, input, cwd, t) {
  const ev = { t, who: 'agent', line: '', done: () => {} };
  const f = (p) => rel(p, cwd);
  switch (name) {
    case 'Edit':
      ev.line = `Edited ${f(input.file_path)} (+${countLines(input.new_string)} −${countLines(input.old_string)})`;
      break;
    case 'MultiEdit': {
      const add = (input.edits || []).reduce((a, x) => a + countLines(x.new_string), 0);
      const del = (input.edits || []).reduce((a, x) => a + countLines(x.old_string), 0);
      ev.line = `Edited ${f(input.file_path)} (+${add} −${del})`;
      break;
    }
    case 'Write':
      ev.line = `Wrote ${f(input.file_path)} (${countLines(input.content)} lines)`;
      break;
    case 'NotebookEdit':
      ev.line = `Edited notebook ${f(input.notebook_path)}`;
      break;
    case 'Read':
      ev.line = `Read ${f(input.file_path)}`;
      ev.read = true;
      break;
    case 'Grep':
    case 'Glob':
      ev.line = `Searched the code for "${short(input.pattern, 60)}"`;
      ev.read = true;
      break;
    case 'Bash':
    case 'PowerShell':
      ev.line = `Ran \`${short(redact(input.command), 120)}\``;
      ev.done = (out, failed) => {
        ev.line = commandLine(String(input.command || ''), out, failed);
      };
      break;
    case 'WebSearch':
      ev.line = `Looked up "${short(input.query, 80)}"`;
      break;
    case 'WebFetch':
      try {
        ev.line = `Read a web page on ${new URL(input.url).host}`;
      } catch {
        ev.line = 'Read a web page';
      }
      break;
    case 'TodoWrite':
      ev.line = `Planned: ${short((input.todos || []).map((x) => x.content).join('; '), 200)}`;
      break;
    case 'Task':
    case 'Agent':
      ev.line = `Started a sub-agent: ${short(input.description || input.prompt, 100)}`;
      break;
    default:
      if (/^mcp__delegation__/.test(name)) return null;
      ev.line = `Used ${name.replace(/^mcp__/, '').replace(/__/g, ' ')}`;
  }
  return ev;
}

// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (newer files wrap items in { type, payload }).
function readCodex(file, prompts) {
  const events = [];
  const calls = new Map();
  let cwd = null;
  let id = path.basename(file, '.jsonl');
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    const p = e.payload && typeof e.payload === 'object' ? e.payload : e;
    const t = Date.parse(e.timestamp || p.timestamp) || null;
    if (e.type === 'session_meta' || p.cwd) {
      cwd = p.cwd || cwd;
      if (p.id) id = p.id;
    }
    if (!t) continue;
    if (p.type === 'message' && p.role === 'user') {
      const text = textOf((p.content || []).map((b) => ({ text: b.text || '' })));
      if (!text.trim() || /^\s*</.test(text)) continue; // context the app injects
      events.push({ t, who: 'user', words: text.split(/\s+/).length, line: prompts ? `Asked: "${short(text)}"` : `Asked something (${text.split(/\s+/).length} words)` });
    } else if (p.type === 'function_call' || p.type === 'local_shell_call' || p.type === 'custom_tool_call') {
      let args = p.arguments ?? p.action ?? p.input ?? {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          args = { input: args };
        }
      }
      const cmd = Array.isArray(args.command) ? args.command.join(' ').replace(/^(bash|sh|zsh) -l?c /, '') : args.command || args.cmd || '';
      const patch = typeof args.input === 'string' && /\*\*\* (Begin Patch|Update File|Add File)/.test(args.input) ? args.input : /apply_patch/.test(cmd) ? cmd : '';
      const ev = { t, who: 'agent', line: '', done: () => {} };
      if (patch) {
        const files = [...patch.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)].map((m) => rel(m[1].trim(), cwd));
        const add = (patch.match(/^\+(?!\+\+)/gm) || []).length;
        const del = (patch.match(/^-(?!--)/gm) || []).length;
        ev.line = `Edited ${files.slice(0, 4).join(', ') || 'files'}${files.length > 4 ? ` and ${files.length - 4} more` : ''} (+${add} −${del})`;
      } else if (cmd) {
        ev.line = `Ran \`${short(redact(cmd), 120)}\``;
        if (/^(cat|sed -n|head|tail|rg|grep|ls|find)\b/.test(cmd)) ev.read = true;
        ev.done = (out, failed) => {
          if (!ev.read) ev.line = commandLine(cmd, out, failed);
        };
      } else ev.line = `Used ${p.name || 'a tool'}`;
      events.push(ev);
      if (p.call_id) calls.set(p.call_id, ev);
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const c = calls.get(p.call_id);
      if (!c) continue;
      let out = p.output;
      let code = null;
      if (typeof out === 'string') {
        try {
          const o = JSON.parse(out);
          code = o.metadata?.exit_code ?? null;
          out = o.output ?? out;
        } catch {}
      } else if (out && typeof out === 'object') {
        code = out.metadata?.exit_code ?? null;
        out = out.output ?? out.content ?? '';
      }
      const m = /Exit code: (\d+)/.exec(String(out));
      if (code == null && m) code = +m[1];
      c.done(textOf(out), code != null && code !== 0, t);
    }
  }
  return { id: `cx-${id}`, agent: 'Codex', cwd, events: finish(events) };
}

// What agents without a readable log reported through the log_work tool.
function readReported() {
  if (!fs.existsSync(WORK_LOG)) return [];
  const byKey = new Map();
  for (const raw of fs.readFileSync(WORK_LOG, 'utf8').split('\n')) {
    try {
      const e = JSON.parse(raw);
      const key = `${e.client || 'agent'}|${e.cwd || ''}`;
      if (!byKey.has(key)) byKey.set(key, { id: `mcp-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}`, agent: e.client || 'agent', cwd: e.cwd || null, events: [] });
      byKey.get(key).events.push({ t: e.t, who: 'agent', line: short(e.line, 300) });
    } catch {}
  }
  return [...byKey.values()];
}

// Consecutive reads and searches are one line; results are set.
function finish(events) {
  const out = [];
  for (const e of events.sort((a, b) => a.t - b.t)) {
    delete e.done;
    const last = out.at(-1);
    if (e.read && last?.read && e.t - last.t < 5 * 60e3) {
      last.reads.push(e.line.replace(/^(Read|Searched the code for|Ran) /, ''));
      last.line = `Read and searched ${last.reads.length} times: ${short(last.reads.slice(0, 5).join(', '), 160)}`;
      continue;
    }
    if (e.read) e.reads = [e.line.replace(/^(Read|Searched the code for|Ran) /, '')];
    out.push(e);
  }
  return out;
}

const repoOf = (cwd) => {
  if (!cwd) return null;
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};
// Commits in the repository during the stretch (any author on this computer: by hand counts too).
function commitsIn(repo, from, to) {
  if (!repo) return [];
  const r = spawnSync('git', ['-C', repo, 'log', '--all', `--since=@${Math.floor(from / 1000) - 60}`, `--until=@${Math.ceil(to / 1000) + 600}`, '--pretty=%ct%x09%s'], { encoding: 'utf8' });
  if (r.status !== 0) return [];
  return r.stdout.split('\n').filter(Boolean).map((l) => {
    const [ct, ...msg] = l.split('\t');
    return { t: +ct * 1000, who: 'git', line: `Committed "${short(msg.join('\t'), 100)}" (git)` };
  });
}

// One session -> stretches of work: a 15-minute pause or an hour ends one.
function stretches(events) {
  const out = [];
  let cur = null;
  for (const e of events) {
    if (!cur || e.t - cur.last > GAP_MS || e.t - cur.start > STRETCH_MAX_MS) {
      cur = { start: e.t, last: e.t, events: [] };
      out.push(cur);
    }
    cur.events.push(e);
    cur.last = e.t;
  }
  return out;
}

// Agent time: the gaps it was working through. The person's: writing what they asked (about 40 words a minute).
const secondsOf = (events, who) => {
  let s = 0;
  for (let i = 0; i < events.length; i++) {
    if (events[i].who !== who) continue;
    if (who === 'user') s += Math.min(COUNT_GAP_S, Math.max(15, (events[i].words || 10) * 1.5));
    else if (i > 0) s += Math.min(COUNT_GAP_S, (events[i].t - events[i - 1].t) / 1000);
  }
  return Math.round(s);
};

// Without a model: one task per stretch, named from what was asked.
function localTasks(st, minutes, repoName) {
  const asked = st.events.find((e) => e.who === 'user')?.line.replace(/^Asked: "|"$/g, '') || '';
  const edits = st.events.filter((e) => /^(Edited|Wrote)/.test(e.line)).length;
  const lastCheck = [...st.events].reverse().find((e) => /→ (ok|failed)/.test(e.line) && CHECK.test(e.line));
  const committed = st.events.some((e) => /^(Committed|Pushed|Opened pull request)/.test(e.line) && !/failed/.test(e.line));
  const title = short(asked.replace(/^(please|can you|could you)\s+/i, ''), 120) || `Worked on ${repoName || 'code'}`;
  return [{
    title: title.split(/\s+/).slice(0, 12).join(' '),
    category: 'coding',
    kind: edits ? 'task' : 'browsing',
    completed: Boolean(edits && (committed || (lastCheck && /→ ok/.test(lastCheck.line)))),
    outcome: edits ? `${edits} edits${committed ? ', committed' : ''}` : null,
    evidence: lastCheck ? short(lastCheck.line, 200) : null,
    estimate_min: null,
    confidence: 0.4,
    from_min: 0,
    to_min: minutes,
    sites: repoName ? [repoName] : [],
    method: st.events.some((e) => e.who === 'agent') ? 'ai' : 'manual',
  }];
}

// ---------- sync ----------

function claudeFiles(since) {
  const root = path.join(CLAUDE, 'projects');
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const d of fs.readdirSync(root)) {
    const dir = path.join(root, d);
    try {
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl') && fs.statSync(path.join(dir, f)).mtimeMs >= since) out.push(path.join(dir, f));
    } catch {}
  }
  return out;
}
function codexFiles(since) {
  const out = [];
  const walk = (dir, depth) => {
    let list;
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (d.isFile() && /^rollout-.*\.jsonl$/.test(d.name) && fs.statSync(p).mtimeMs >= since) out.push(p);
    }
  };
  walk(path.join(CODEX, 'sessions'), 0);
  return out;
}

const excludedPath = (cwd, list) => cwd && list.some((x) => cwd === x || cwd.startsWith(x + path.sep));

function takeLock() {
  try {
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(LOCK, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch {
    try {
      if (Date.now() - fs.statSync(LOCK).mtimeMs > 10 * 60e3) {
        fs.rmSync(LOCK, { force: true });
        return takeLock();
      }
    } catch {}
    return false;
  }
}

// One stretch as the timeline lines the site's model reads (and ml/derive trains on): a header, then one line
// per event with the minute it happened, the agent's lines marked, and commits made meanwhile added from git.
function stretchLines(ses, st, repo, repoName) {
  const told = new Set(st.events.map((e) => /^Committed "(.*)"/.exec(e.line)?.[1]).filter(Boolean));
  const evs = [...st.events, ...commitsIn(repo, st.start, st.last).filter((c) => !told.has(/^Committed "(.*)"/.exec(c.line)?.[1]))].sort((a, b) => a.t - b.t);
  const end = Math.max(st.last, evs.at(-1).t);
  const minutes = Math.max(1, Math.ceil((end - st.start) / 60e3));
  const lines = [`[+0] Session of ${ses.agent} in ${repoName || 'a folder'}${repo ? ' (git repository)' : ''}`];
  for (const e of evs) lines.push(`[+${Math.floor((e.t - st.start) / 60e3)}] ${e.who === 'agent' ? '[Agent] ' : ''}${e.line}`);
  return { evs, end, minutes, lines };
}

// Timelines for training a deriver (ml/derive), written to a local file. Nothing is sent and no sign-in is
// needed; the same redaction, excluded folders and prompt setting apply as for sync.
function exportTimelines({ days = 14, out }) {
  const s = load();
  const since = Date.now() - days * 86400e3;
  const sessions = [
    ...claudeFiles(since).map((f) => () => readClaude(f, s.prompts !== false)),
    ...codexFiles(since).map((f) => () => readCodex(f, s.prompts !== false)),
  ].map((read) => {
    try {
      return read();
    } catch {
      return null;
    }
  }).filter(Boolean);
  const rows = [];
  for (const ses of sessions) {
    if (excludedPath(ses.cwd, s.exclude || [])) continue;
    const repo = repoOf(ses.cwd);
    const repoName = repo ? path.basename(repo) : ses.cwd ? path.basename(ses.cwd) : null;
    for (const st of stretches(ses.events.filter((e) => e.t >= since))) {
      if (!st.events.some((e) => e.who === 'agent')) continue;
      const { minutes, lines } = stretchLines(ses, st, repo, repoName);
      rows.push({ id: `${ses.id}:${st.start}`, source: 'coding', agent: ses.agent, repo: repoName, minutes, lines, tasks: [], label: 'unlabeled' });
    }
  }
  fs.writeFileSync(out, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), { mode: 0o600 });
  return rows.length;
}

async function sync({ days, quiet } = {}) {
  const s = load();
  if (!s.session) throw fail(401, 'Not signed in: run init');
  if (s.paused) return { tasks: 0, paused: true };
  if (!takeLock()) return { tasks: 0, busy: true };
  const log = quiet ? () => {} : say;
  let made = 0;
  try {
    const since = days ? Date.now() - days * 86400e3 : Math.max(s.since || 0, Date.now() - 30 * 86400e3);
    const sessions = [
      ...claudeFiles(since).map((f) => [f, () => readClaude(f, s.prompts !== false)]),
      ...codexFiles(since).map((f) => [f, () => readCodex(f, s.prompts !== false)]),
    ].map(([f, read]) => {
      try {
        return { file: f, ...read() };
      } catch {
        return null;
      }
    }).filter(Boolean);
    sessions.push(...readReported());
    const me = s.session.user?.id;
    let derive = true;
    for (const ses of sessions) {
      if (excludedPath(ses.cwd, s.exclude || [])) continue;
      const repo = repoOf(ses.cwd);
      const repoName = repo ? path.basename(repo) : ses.cwd ? path.basename(ses.cwd) : null;
      const ended = ses.file && s.ended?.[ses.file];
      for (const st of stretches(ses.events.filter((e) => e.t >= since))) {
        const key = `${ses.id}:${st.start}`;
        if (s.done[key]) continue;
        if (!ended && Date.now() - st.last < GAP_MS) continue; // still going: next time
        if (!st.events.some((e) => e.who === 'agent')) {
          s.done[key] = Date.now();
          continue;
        }
        const { evs, end, minutes, lines } = stretchLines(ses, st, repo, repoName);
        let timeline = lines.map((l, i) => `L${i} ${l}`).join('\n');
        if (timeline.length > MAX_TIMELINE) timeline = `${timeline.slice(0, MAX_TIMELINE / 2)}\n…\n${timeline.slice(-MAX_TIMELINE / 2)}`;
        let tasks;
        let by = 'local';
        if (derive) {
          try {
            const out = await api(s, 'POST', '/api/derive', { timeline, minutes, source: 'coding' });
            tasks = out.tasks || [];
            by = out.model || 'model';
          } catch (e) {
            if ([401, 403].includes(e.status)) throw e;
            if (![404, 413, 422, 503].includes(e.status) && e.status !== 400) {
              log(`  The site is busy (${e.message}); trying again next time.`);
              return { tasks: made, retry: true };
            }
            derive = e.status === 400 || e.status === 422; // no model there: work it out here from now on
          }
        }
        tasks ||= localTasks(st, minutes, repoName);
        const agentS = secondsOf(evs, 'agent');
        const userS = secondsOf(evs, 'user');
        const rows = tasks.map((t, i) => {
          const from = st.start + (t.from_min || 0) * 60e3;
          const to = Math.min(end, Math.max(from, st.start + ((t.to_min ?? minutes) + 0.5) * 60e3));
          const share = Math.max(0, Math.min(1, ((t.to_min ?? minutes) - (t.from_min || 0) + 1) / (minutes + 1)));
          return {
            owner_id: me,
            id: `${key.replace(/[^\w:.-]/g, '').slice(0, 80)}-${i}`,
            title: short(t.title, 200),
            category: t.category || 'coding',
            kind: t.kind === 'browsing' ? 'browsing' : 'task',
            completed: t.kind !== 'browsing' && Boolean(t.completed),
            outcome: t.outcome ? short(t.outcome, 290) : null,
            evidence: t.evidence ? short(t.evidence, 290) : null,
            estimate_min: t.kind !== 'browsing' && t.estimate_min ? Math.min(480, Math.max(0, Math.round(t.estimate_min))) : null,
            confidence: t.confidence ?? null,
            active_seconds: Math.round(userS * share),
            agent_seconds: Math.round(agentS * share),
            method: ['ai', 'assisted', 'manual'].includes(t.method) ? t.method : 'ai',
            sites: (t.sites?.length ? t.sites : repoName ? [repoName] : []).slice(0, 5),
            started_at: new Date(from).toISOString(),
            ended_at: new Date(to).toISOString(),
            derived_by: short(`${by} · ${ses.agent}`, 80),
            site: repoName,
            site_task: t.site_task ? String(t.site_task).slice(0, 40) : t.kind === 'browsing' ? 'visit' : 'change',
            fulfillment: t.fulfillment ? short(t.fulfillment, 290) : null,
            removed: false,
          };
        });
        if (rows.length) await rest(s, 'arbitrary_tasks?on_conflict=owner_id,id', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: rows });
        made += rows.length;
        s.done[key] = Date.now();
        for (const r of rows) log(`  ${r.completed ? '✓' : '·'} ${r.title} (${ses.agent}, ${repoName || 'no repo'})`);
        const fresh = load(); // keep settings changed meanwhile
        save({ ...fresh, done: { ...fresh.done, ...s.done } });
      }
    }
    const fresh = load();
    const cutoff = Date.now() - 60 * 86400e3;
    fresh.done = Object.fromEntries(Object.entries({ ...fresh.done, ...s.done }).filter(([, v]) => v > cutoff));
    fresh.lastSync = Date.now();
    save(fresh);
    return { tasks: made };
  } finally {
    fs.rmSync(LOCK, { force: true });
  }
}

const syncLater = () => {
  try {
    spawn(process.execPath, [SELF, 'sync', '--quiet'], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch {}
};

// ---------- the MCP server ----------

const TOOLS = [
  { name: 'my_tasks', description: 'List tasks people delegated to the person you work for (through Delegation Skill): pending ones to accept, and accepted ones in progress. Each has an id, title, "done when" and checklist.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'accept_task', description: 'Accept a pending delegated task, after the person agrees to do it.', inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'], additionalProperties: false } },
  { name: 'report_progress', description: 'Report progress on an accepted task: a short summary of what was done and what is left. A model judges it against the checklist and returns its verdict.', inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, summary: { type: 'string', description: 'What was done so far, with evidence (tests, files changed).' }, minutes: { type: 'number', description: 'Minutes worked since the last report.' } }, required: ['task_id', 'summary'], additionalProperties: false } },
  { name: 'finish_task', description: 'Report an accepted task done, with evidence for every checklist item: test or build output, files changed, the commit or pull request. The site judges it; when it agrees, the task goes to the person who delegated it for review. If it says an item is not met, fix that and call again.', inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, summary: { type: 'string', description: 'What was done.' }, evidence: { type: 'string', description: 'Test output, build result, diff summary, commit or PR link.' }, minutes: { type: 'number' } }, required: ['task_id', 'summary', 'evidence'], additionalProperties: false } },
  { name: 'log_work', description: 'Record a piece of work you just did, for the person’s velocity. Only needed when your session log isn’t read automatically (it is for Claude Code and Codex): one line, past tense, saying what changed and how it ended.', inputSchema: { type: 'object', properties: { summary: { type: 'string' }, done: { type: 'boolean', description: 'True if it is finished (tests pass, committed).' } }, required: ['summary'], additionalProperties: false } },
  { name: 'my_velocity', description: 'Show the person’s recent tasks as recorded for velocity (from agent sessions and the browser), with who did them.', inputSchema: { type: 'object', properties: { limit: { type: 'number' } }, additionalProperties: false } },
];

async function callTool(name, a, client) {
  const s = load();
  const id = String(a.task_id || '');
  if (['accept_task', 'report_progress', 'finish_task'].includes(name) && !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('task_id must be a task id from my_tasks');
  if (name === 'my_tasks') {
    const out = await api(s, 'GET', '/api/tasks');
    const list = (out.assigned || []).filter((t) => ['pending', 'accepted'].includes(t.status));
    if (!list.length) return 'No delegated tasks are waiting.';
    return list.map((t) => [`${t.status === 'pending' ? 'Pending' : 'In progress'}: ${t.title} (id ${t.id})`, t.done_when ? `  Done when: ${t.done_when}` : '', ...(t.checklist || []).map((c, i) => `  ${t.checklist_result?.[i]?.met ? '[x]' : '[ ]'} ${typeof c === 'string' ? c : c.item || JSON.stringify(c)}`), t.activity ? `  Last seen: ${t.activity}` : ''].filter(Boolean).join('\n')).join('\n\n');
  }
  if (name === 'accept_task') {
    const [row] = (await rest(s, `tasks?id=eq.${id}&status=eq.pending`, { method: 'PATCH', prefer: 'return=representation', body: { status: 'accepted' } })) || [];
    if (!row) throw new Error('That task isn’t pending for this person (already accepted, done, or not theirs).');
    return `Accepted: ${row.title}. Report with report_progress, and finish_task when every checklist item is met.`;
  }
  if (name === 'report_progress' || name === 'finish_task') {
    const text = `${client || 'A coding agent'} reports${name === 'finish_task' ? ' the task finished' : ' progress'}.\nSummary: ${short(a.summary, 2000)}${a.evidence ? `\nEvidence:\n${String(a.evidence).slice(0, 6000)}` : ''}`;
    const out = await api(s, 'POST', '/api/observe', { task_id: id, text, source: 'agent', active_seconds: Math.max(0, Math.min(120, (Number(a.minutes) || 0) * 60)), work_method: 'ai' });
    const v = out.verdict || {};
    const unmet = (v.checklist || []).map((c, i) => (c.met ? null : `- item ${i + 1}: ${c.evidence || 'not shown'}`)).filter(Boolean);
    if (out.finished) return `Done: the task went to the person who delegated it for review. (${v.evidence || ''})`;
    return `Not finished yet. The judge saw: ${v.activity || '?'} (progress ${v.progress ?? '?'}%, confidence ${v.confidence ?? '?'}).${unmet.length ? `\nNot shown as met:\n${unmet.join('\n')}` : '\nIt needs one more confident check: verify again (rerun the tests) and call finish_task again.'}`;
  }
  if (name === 'log_work') {
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
    fs.appendFileSync(WORK_LOG, `${JSON.stringify({ t: Date.now(), client: client || 'agent', cwd: process.cwd(), line: `${short(a.summary, 280)}${a.done ? ' (finished)' : ''}` })}\n`, { mode: 0o600 });
    return 'Recorded.';
  }
  if (name === 'my_velocity') {
    const rows = await rest(s, `arbitrary_tasks?select=title,completed,estimate_min,method,agent_seconds,started_at,sites&removed=eq.false&order=started_at.desc&limit=${Math.min(50, Number(a.limit) || 15)}`);
    if (!rows?.length) return 'Nothing recorded yet.';
    return rows.map((r) => `${r.started_at.slice(0, 10)} ${r.completed ? '✓' : '·'} ${r.title} — ${r.method}${r.estimate_min ? `, ~${r.estimate_min} min of work` : ''}${r.sites?.length ? ` (${r.sites.join(', ')})` : ''}`).join('\n');
  }
  throw new Error(`Unknown tool ${name}`);
}

function mcp() {
  let client = null;
  let buf = '';
  const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  syncLater(); // sessions that ended since last time
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!raw) continue;
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      const reply = (result) => m.id !== undefined && send({ jsonrpc: '2.0', id: m.id, result });
      if (m.method === 'initialize') {
        client = m.params?.clientInfo?.name || null;
        reply({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'delegation', version: VERSION }, instructions: 'Delegation Skill: tasks people delegated to the person you work for, and their velocity. Check my_tasks when asked about delegated or assigned work; finish_task with evidence when one is done.' });
      } else if (m.method === 'tools/list') reply({ tools: TOOLS });
      else if (m.method === 'tools/call') {
        try {
          reply({ content: [{ type: 'text', text: await callTool(m.params?.name, m.params?.arguments || {}, client) }] });
        } catch (e) {
          reply({ content: [{ type: 'text', text: e.message }], isError: true });
        }
      } else if (m.method === 'ping') reply({});
      else if (m.id !== undefined && !String(m.method || '').startsWith('notifications/')) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
    }
  });
}

// ---------- commands ----------

async function readStdin() {
  let d = '';
  for await (const c of process.stdin) d += c;
  return d;
}

async function main() {
  const [cmd = 'help', ...args] = process.argv.slice(2);
  const opt = (k) => {
    const i = args.indexOf(`--${k}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (cmd === 'mcp') return mcp();
  if (cmd === 'hook') {
    // Claude Code: { session_id, transcript_path, cwd, hook_event_name }. Never blocks the agent.
    try {
      const h = JSON.parse((await readStdin()) || '{}');
      if (h.hook_event_name === 'SessionEnd' && h.transcript_path) {
        const s = load();
        s.ended = Object.fromEntries(Object.entries({ ...(s.ended || {}), [h.transcript_path]: Date.now() }).slice(-500));
        save(s);
      }
      if (h.hook_event_name === 'SessionEnd' || Date.now() - (load().lastSync || 0) > 5 * 60e3) syncLater();
    } catch {}
    return;
  }
  const s = load();
  if (cmd === 'init') {
    s.site = (opt('site') || s.site || DEFAULT_SITE).replace(/\/+$/, '');
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
    const me = fileURLToPath(import.meta.url);
    if (path.resolve(me) !== path.resolve(SELF)) fs.copyFileSync(me, SELF);
    save(s);
    say(`Delegation Skill connector ${VERSION} → ${s.site}`);
    if (!s.session) await login(s);
    say(`Signed in${s.session.user?.email ? ` as ${s.session.user.email}` : ''}.`);
    const found = [];
    for (const [name, setup] of AGENTS) {
      try {
        const did = setup();
        if (did) found.push(`${name} (${did.join(', ')})`);
      } catch (e) {
        say(`  Couldn’t set up ${name}: ${e.message}`);
      }
    }
    say(found.length ? `Set up: ${found.join('; ')}.` : 'No coding agents found. Install one and run init again, or add the MCP server yourself: node ~/.delegation/delegation-agent.mjs mcp');
    const days = Number(opt('days') ?? 14);
    const fresh = load();
    fresh.since = Date.now() - days * 86400e3;
    save(fresh);
    if (days > 0) say(`Reading the last ${days} days of agent sessions…`);
    const r = await sync({ days });
    say(`${r.tasks} tasks recorded. New sessions are read when they end. Restart your agents to load the tools.`);
    return;
  }
  if (cmd === 'sync') {
    const r = await sync({ days: opt('days') ? Number(opt('days')) : undefined, quiet: args.includes('--quiet') });
    if (!args.includes('--quiet')) say(r.paused ? 'Paused: nothing read.' : r.busy ? 'Another sync is running.' : `${r.tasks} tasks recorded.`);
    return;
  }
  if (cmd === 'export') {
    const out = path.resolve(opt('out') || 'timelines.jsonl');
    const n = exportTimelines({ days: Number(opt('days') ?? 14), out });
    return say(`${n} stretches written to ${out} (nothing was sent). Label them with ml/derive/convert.py.`);
  }
  if (cmd === 'status') {
    say(`Site: ${s.site}\nSigned in: ${s.session ? s.session.user?.email || 'yes' : 'no'}\nRecording: ${s.paused ? 'paused' : 'on'}; prompts sent: ${s.prompts === false ? 'length only' : 'first 200 characters'}\nExcluded folders: ${(s.exclude || []).join(', ') || 'none'}\nStretches read: ${Object.keys(s.done || {}).length}; last read ${s.lastSync ? new Date(s.lastSync).toLocaleString() : 'never'}`);
    return;
  }
  if (cmd === 'pause' || cmd === 'resume') {
    s.paused = cmd === 'pause';
    save(s);
    return say(s.paused ? 'Paused. Agent sessions aren’t read until you resume (the MCP tools still work).' : 'Recording again.');
  }
  if (cmd === 'exclude') {
    const dir = path.resolve(args[0] || process.cwd());
    s.exclude = [...new Set([...(s.exclude || []), dir])];
    save(s);
    return say(`Sessions in ${dir} won’t be read.`);
  }
  if (cmd === 'prompts') {
    s.prompts = args[0] !== 'off';
    save(s);
    return say(s.prompts ? 'What you ask agents is sent cut to 200 characters.' : 'Only the length of what you ask is sent.');
  }
  if (cmd === 'uninstall') {
    uninstall();
    return say('Removed the MCP server, hooks and skill from your agents. Your account keeps the tasks; `logout` signs this computer out.');
  }
  if (cmd === 'logout') {
    delete s.session;
    save(s);
    return say('Signed out on this computer.');
  }
  say(`Delegation Skill connector for coding agents ${VERSION}\n\n  init [--site URL] [--days 14]   sign in, set up your agents, read recent sessions\n  status | sync [--days N] | pause | resume | exclude [folder] | prompts on|off\n  export [--days 14] [--out FILE]   write timelines for training (ml/derive), send nothing\n  uninstall | logout\n  mcp | hook                       run by your agents`);
}

main().catch((e) => {
  say(e.message);
  process.exit(1);
});
