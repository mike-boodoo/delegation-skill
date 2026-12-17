// Vercel serverless function: a real browser in the cloud, for work on sites that need a sign-in
// (X, GitHub, Google, Spotify, Notion, Strava, or any other site).
//
// The built-in browser loads pages through /api/browse in a sandboxed frame, which can't keep a
// sign-in. This one is a real Chrome hosted by Browserbase. The assignee sees it in a live view
// inside the app and signs in to sites there themselves; their sign-ins are kept in a per-person
// Browserbase "context", so they only sign in once. The AI agent acts in the same browser, and the
// browser monitor reads it (page image, text, and what was clicked and typed) to judge completion.
//
// GET  /api/cloud-browser -> { configured, missing: [names of unset settings] }
// POST /api/cloud-browser { op, ... }
//   start    { profile?, session? }        -> { session, profile, liveUrl }  (reuses a running session)
//   observe  { session, image, elements }  -> { url, title, text, fields, events, elements?, image? }
//   act      { session, action, ref, text, submit, value, key, direction } -> { ok, note }
//   navigate { session, url }              -> { ok, note }
//   end      { session }                   -> { ok }
// `session` and `profile` are sealed tokens bound to the signed-in user: they can't be read,
// forged or used by anyone else. The Browserbase API key never leaves the server.
//
// Env: BROWSERBASE_API_KEY, BROWSERBASE_PROJECT_ID, CLOUD_BROWSER_SECRET (32+ characters);
//      SUPABASE_URL + SUPABASE_ANON_KEY (optional, binds sessions to app users).

import { chromium } from 'playwright-core';
import { seal, unseal } from './_lib/crypto.js';
import { currentUserId } from './_lib/auth.js';

export const config = { maxDuration: 60 };

const API = process.env.BROWSERBASE_API_URL || 'https://api.browserbase.com/v1';
const SESSION_SECONDS = 30 * 60;
// Names (never values) of the settings that are missing or too short, so a deploy can be checked from outside.
const missing = () => [
  !process.env.BROWSERBASE_API_KEY && 'BROWSERBASE_API_KEY',
  !process.env.BROWSERBASE_PROJECT_ID && 'BROWSERBASE_PROJECT_ID',
  (process.env.CLOUD_BROWSER_SECRET || '').length < 32 && 'CLOUD_BROWSER_SECRET (32+ characters)',
].filter(Boolean);
const configured = () => missing().length === 0;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function bb(path, { method = 'GET', body } = {}) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { 'X-BB-API-Key': process.env.BROWSERBASE_API_KEY, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status === 404 ? 404 : 502, `Cloud browser: ${data.message || data.error || `error ${r.status}`}`);
  return data;
}

async function liveUrl(sessionId) {
  const d = await bb(`/sessions/${sessionId}/debug`);
  const url = d.debuggerFullscreenUrl || d.pages?.at(-1)?.debuggerFullscreenUrl;
  return url ? `${url}${url.includes('?') ? '&' : '?'}navbar=false` : null;
}

async function start(uid, body) {
  // A running session of this person's: hand it back.
  const prev = body.session && unseal(body.session);
  if (prev?.uid === uid) {
    const s = await bb(`/sessions/${prev.sid}`).catch(() => null);
    if (s?.status === 'RUNNING') return { session: body.session, profile: body.profile, liveUrl: await liveUrl(prev.sid) };
  }
  // The person's saved browser profile (cookies, so their sign-ins), or a new one.
  let profile = body.profile && unseal(body.profile);
  if (profile?.uid !== uid) profile = null;
  if (!profile) {
    const c = await bb('/contexts', { method: 'POST', body: { projectId: process.env.BROWSERBASE_PROJECT_ID } });
    profile = { uid, ctx: c.id };
  }
  const s = await bb('/sessions', {
    method: 'POST',
    body: {
      projectId: process.env.BROWSERBASE_PROJECT_ID,
      keepAlive: true,
      timeout: SESSION_SECONDS,
      browserSettings: { context: { id: profile.ctx, persist: true }, viewport: { width: 1280, height: 800 }, blockAds: true },
    },
  });
  return { session: seal({ uid, sid: s.id }), profile: seal(profile), liveUrl: await liveUrl(s.id) };
}

// Connect to the session over CDP for one request; the session itself keeps running (keepAlive).
async function withPage(sessionId, fn) {
  const s = await bb(`/sessions/${sessionId}`);
  if (s.status && s.status !== 'RUNNING') throw new HttpError(410, 'The cloud browser session has ended; start it again');
  const url = s.connectUrl || `wss://connect.browserbase.com?apiKey=${process.env.BROWSERBASE_API_KEY}&sessionId=${sessionId}`;
  const browser = await chromium.connectOverCDP(url, { timeout: 15000 });
  try {
    const pages = browser.contexts().flatMap((c) => c.pages());
    const page = pages.at(-1) || (await (browser.contexts()[0] || (await browser.newContext())).newPage());
    return await fn(page);
  } finally {
    await browser.close().catch(() => {});
  }
}

// Runs in the page: records what happens between two reads (installed on first read of each page),
// and lists the elements the agent can act on. Secret fields are never reported.
function pageScript({ elements, drainEvents }) {
  const SECRET = /pass|pwd|card|cvc|cvv|ccnum|cc-|one-time|otp|ssn|security.?code|pin\b/i;
  const secret = (el) => (el.getAttribute?.('type') || '').toLowerCase() === 'password' || SECRET.test(`${el.name || ''} ${el.id || ''} ${el.getAttribute?.('autocomplete') || ''}`);
  const label = (el) => {
    let lab = '';
    try { lab = el.labels?.[0]?.innerText || ''; } catch {}
    const t = (lab || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || el.name || el.id || el.tagName).toString().trim().replace(/\s+/g, ' ');
    return `${el.tagName.toLowerCase()} "${t.slice(0, 60)}"`;
  };
  if (!window.__dcRec) {
    window.__dcRec = true;
    window.__dcLog = [];
    const log = (line) => {
      window.__dcLog.push(`${new Date().toLocaleTimeString()} ${window.__dcAgent ? '[AI] ' : ''}${line}`);
      if (window.__dcLog.length > 80) window.__dcLog.shift();
    };
    addEventListener('click', (e) => log(`Clicked ${label(e.target.closest('a,button,[role],input,label,summary') || e.target)}`), true);
    addEventListener('change', (e) => {
      const el = e.target;
      if (!el.tagName) return;
      log(secret(el) ? `Filled in ${label(el)} (private)` : `Set ${label(el)} to "${String(el.value ?? '').slice(0, 80)}"`);
    }, true);
    addEventListener('input', (e) => {
      const el = e.target;
      if (el.isContentEditable) {
        clearTimeout(el.__dcT);
        el.__dcT = setTimeout(() => log(`Typed in ${label(el)}: "${el.innerText.slice(-80)}"`), 1500);
      }
    }, true);
    addEventListener('submit', (e) => log(`Submitted form ${label(e.target)}`), true);
    log(`Opened ${location.href}`);
  }
  const events = drainEvents ? window.__dcLog.splice(0) : [];
  const fields = [...document.querySelectorAll('input:not([type=hidden]),textarea,select')].slice(0, 40)
    .filter((el) => el.value && !secret(el)).map((el) => `${label(el)} = "${String(el.value).slice(0, 120)}"`);
  let list;
  if (elements) {
    document.querySelectorAll('[data-dc-ref]').forEach((el) => el.removeAttribute('data-dc-ref'));
    list = [];
    const SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=textbox],[contenteditable=""],[contenteditable=true]';
    for (const el of document.querySelectorAll(SEL)) {
      if (list.length >= 150) break;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      if (el.type === 'hidden' || el.disabled || r.width < 2 || r.height < 2 || st.visibility === 'hidden' || st.display === 'none') continue;
      const n = list.length + 1;
      el.setAttribute('data-dc-ref', String(n));
      const tag = el.tagName.toLowerCase();
      let extra = '';
      if (tag === 'a') extra = ` -> ${(el.href || '').slice(0, 120)}`;
      else if (secret(el)) extra = ' (private: the person fills this in)';
      else if (el.type === 'checkbox' || el.type === 'radio') extra = el.checked ? ' checked' : ' unchecked';
      else if ('value' in el && el.value && tag !== 'button') extra = ` value="${String(el.value).slice(0, 80)}"`;
      if (tag === 'select') extra += ` options: ${[...el.options].slice(0, 15).map((o) => o.text.trim()).join(' | ')}`;
      const where = r.bottom < 0 || r.top > innerHeight ? ' (off screen)' : '';
      list.push(`[${n}] ${tag}${el.type && tag === 'input' ? `[type=${el.type}]` : ''} ${label(el).replace(/^\S+ /, '')}${extra}${where}`);
    }
  }
  return { url: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, 8000), fields, events, elements: list };
}

async function observe(page, body) {
  await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
  const s = await page.evaluate(pageScript, { elements: Boolean(body.elements), drainEvents: true });
  if (body.image) {
    const buf = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 10000 }).catch(() => null);
    if (buf) s.image = `data:image/jpeg;base64,${buf.toString('base64')}`;
  }
  return s;
}

async function act(page, a) {
  const settle = () => page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {}).then(() => page.waitForTimeout(800));
  // Marks events from the agent's actions as [AI] in the page's record.
  await page.evaluate(pageScript, { elements: false, drainEvents: false }).catch(() => {});
  await page.evaluate(() => (window.__dcAgent = true)).catch(() => {});
  try {
    const el = () => page.locator(`[data-dc-ref="${Number(a.ref)}"]`).first();
    switch (a.action) {
      case 'click':
        await el().click({ timeout: 5000 });
        break;
      case 'type': {
        const secret = await el().evaluate((n) => /password/i.test(n.getAttribute('type') || '') ||
          /pass|pwd|card|cvc|cvv|cc-|one-time|otp/i.test(`${n.name || ''} ${n.id || ''} ${n.getAttribute('autocomplete') || ''}`), null, { timeout: 5000 });
        if (secret) return { ok: false, note: 'That is a private field (password, card or code). The person has to fill it in.' };
        await el().fill(String(a.text ?? ''), { timeout: 5000 });
        if (a.submit) await el().press('Enter');
        break;
      }
      case 'select':
        await el().selectOption({ label: String(a.value) }, { timeout: 5000 }).catch(() => el().selectOption(String(a.value), { timeout: 5000 }));
        break;
      case 'key':
        await page.keyboard.press(String(a.key || 'Enter'));
        break;
      case 'scroll':
        await page.mouse.wheel(0, a.direction === 'up' ? -650 : 650);
        break;
      default:
        return { ok: false, note: `Unknown action ${a.action}` };
    }
    await settle();
    return { ok: true, note: `${a.action} done` };
  } catch (e) {
    return { ok: false, note: /data-dc-ref/.test(e.message) ? `No element [${a.ref}] on the page now; look at the new list` : e.message.split('\n')[0] };
  } finally {
    await page.evaluate(() => (window.__dcAgent = false)).catch(() => {});
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') return res.status(200).json({ configured: configured(), missing: missing() });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use GET or POST' });
  if (!configured()) return res.status(503).json({ error: 'The cloud browser isn’t set up on this server (BROWSERBASE_API_KEY, BROWSERBASE_PROJECT_ID, CLOUD_BROWSER_SECRET)' });
  const uid = await currentUserId(req);
  if (!uid) return res.status(401).json({ error: 'Sign in first' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

  try {
    if (body.op === 'start') return res.status(200).json(await start(uid, body));
    const s = unseal(body.session || '');
    if (!s || s.uid !== uid) return res.status(403).json({ error: 'Not your cloud browser session' });
    switch (body.op) {
      case 'observe':
        return res.status(200).json(await withPage(s.sid, (page) => observe(page, body)));
      case 'act':
        return res.status(200).json(await withPage(s.sid, (page) => act(page, body)));
      case 'navigate': {
        const url = String(body.url || '');
        if (!/^https?:\/\//i.test(url)) return res.status(400).json({ ok: false, note: 'Give a full http(s) address' });
        return res.status(200).json(await withPage(s.sid, async (page) => {
          await page.evaluate(() => (window.__dcAgent = true)).catch(() => {});
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
          return { ok: true, note: `Opened ${page.url()}` };
        }));
      }
      case 'end':
        await bb(`/sessions/${s.sid}`, { method: 'POST', body: { projectId: process.env.BROWSERBASE_PROJECT_ID, status: 'REQUEST_RELEASE' } }).catch(() => {});
        return res.status(200).json({ ok: true });
      default:
        return res.status(400).json({ error: 'Unknown op' });
    }
  } catch (err) {
    const status = [400, 404, 410, 503].includes(err.status) ? err.status : 502;
    return res.status(status).json({ error: err.message || 'Cloud browser error' });
  }
}
