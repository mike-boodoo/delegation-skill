// Data layer. Two interchangeable backends:
//
//  * SupabaseStore: real accounts (Google / GitHub OAuth), Postgres tables and
//    realtime updates. Used when app/config.js has a Supabase URL and anon key.
//  * DemoStore: no setup. Users and tasks live in this browser's localStorage,
//    each tab signs in as its own user, and tabs sync over BroadcastChannel.
//    Open two tabs to play both sides of a delegation.
//
// Both expose the same API:
//   init() -> user | null           signIn(provider | {name})     signOut()
//   listUsers()  listTasks()  createTask(fields)  updateTask(id, patch)
//   onChange(cb)  mode  ('supabase' | 'demo')
//   listAgents()  getMyAgent()  saveMyAgent(fields)        agent cards (A2A), see api/_lib/a2a.js
//   listKeys()  createKey(label) -> { key }  deleteKey(id)  agent keys (Supabase only)
//   getMemory()  saveMemory(profile)  clearMemory()          memory (interests), kept with the account
//   listImported()  importTasks(rows)  clearImported()      finished tasks brought in from a bundle

import { loadProfile, saveProfile, clearProfile } from './memory.js';

const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Math.random().toString(36).slice(2) + Date.now());

// ---------------------------------------------------------------- Supabase
class SupabaseStore {
  constructor(cfg) {
    this.cfg = cfg;
    this.mode = 'supabase';
    this.listeners = new Set();
    this.user = null;
  }

  async init() {
    const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
    this.sb = createClient(this.cfg.supabaseUrl, this.cfg.supabaseAnonKey);
    const { data } = await this.sb.auth.getSession();
    this.sb.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') location.reload();
    });
    if (!data.session) return null;
    this.user = await this.loadProfile(data.session.user);
    this.subscribe();
    return this.user;
  }

  async loadProfile(authUser) {
    // The profile row is created by a trigger on sign-up (supabase/schema.sql).
    // Retry briefly in case the trigger has not committed yet.
    for (let i = 0; i < 5; i++) {
      const { data } = await this.sb.from('profiles').select('*').eq('id', authUser.id).maybeSingle();
      if (data) return data;
      await new Promise((r) => setTimeout(r, 400));
    }
    const meta = authUser.user_metadata || {};
    return {
      id: authUser.id,
      email: authUser.email,
      display_name: meta.full_name || meta.name || authUser.email,
      handle: meta.user_name || (authUser.email || '').split('@')[0],
      avatar_url: meta.avatar_url || null,
    };
  }

  async signIn(provider) {
    const { error } = await this.sb.auth.signInWithOAuth({
      provider,
      options: { redirectTo: location.origin + location.pathname },
    });
    if (error) throw error;
  }

  async signInWithEmail(email) {
    const { error } = await this.sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
    if (error) throw error;
  }

  async accessToken() {
    const { data } = await this.sb.auth.getSession();
    return data.session?.access_token || null;
  }

  // ------------------------------------------------ portability
  async getMemory() {
    const { data, error } = await this.sb.from('memories').select('profile').eq('user_id', this.user.id).maybeSingle();
    if (error) throw error;
    return data?.profile || null;
  }

  async saveMemory(profile) {
    const { error } = await this.sb.from('memories').upsert({ user_id: this.user.id, profile, updated_at: new Date().toISOString() });
    if (error) throw error;
  }

  async clearMemory() {
    const { error } = await this.sb.from('memories').delete().eq('user_id', this.user.id);
    if (error) throw error;
  }

  async listImported() {
    const { data, error } = await this.sb.from('imported_tasks').select('data').eq('owner_id', this.user.id);
    if (error) throw error;
    return data.map((r) => r.data);
  }

  // Rows already imported (same id) are kept as they are.
  async importTasks(rows) {
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200).map((data) => ({ owner_id: this.user.id, id: data.id, data }));
      const { error } = await this.sb.from('imported_tasks').upsert(chunk, { onConflict: 'owner_id,id', ignoreDuplicates: true });
      if (error) throw error;
    }
    this.emit();
  }

  async clearImported() {
    const { error } = await this.sb.from('imported_tasks').delete().eq('owner_id', this.user.id);
    if (error) throw error;
    this.emit();
  }

  async signOut() {
    await this.sb.auth.signOut();
    location.reload();
  }

  async listUsers() {
    const { data, error } = await this.sb.from('profiles').select('*').order('display_name');
    if (error) throw error;
    return data;
  }

  async listTasks() {
    const { data, error } = await this.sb
      .from('tasks')
      .select('*')
      .or(`delegator_id.eq.${this.user.id},assignee_id.eq.${this.user.id}`)
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data;
  }

  async createTask(fields) {
    const row = { ...fields, delegator_id: this.user.id };
    const { data, error } = await this.sb.from('tasks').insert(row).select().single();
    if (error) throw error;
    return data;
  }

  async updateTask(id, patch) {
    const { data, error } = await this.sb.from('tasks').update(patch).eq('id', id).select().single();
    if (error) throw error;
    return data;
  }

  // Training frames: only stored when the assignee opted in for that task (RLS enforces it).
  async saveFrame(taskId, idx, tMs, image) {
    const { error } = await this.sb.from('task_frames').insert({ task_id: taskId, idx, t_ms: Math.round(tMs), image });
    if (error) throw error;
  }

  async listFrames(taskId) {
    const { data, error } = await this.sb.from('task_frames').select('idx,t_ms,image').eq('task_id', taskId).order('idx');
    if (error) throw error;
    return data;
  }

  // ------------------------------------------------ agent cards (A2A)
  async listAgents() {
    const { data, error } = await this.sb.from('agents').select('*').eq('listed', true).order('name');
    if (error) throw error;
    return data;
  }

  async getMyAgent() {
    const { data, error } = await this.sb.from('agents').select('*').eq('owner_id', this.user.id).maybeSingle();
    if (error) throw error;
    return data;
  }

  async saveMyAgent(fields) {
    const row = { ...fields, owner_id: this.user.id, updated_at: new Date().toISOString() };
    const { data, error } = await this.sb.from('agents').upsert(row, { onConflict: 'owner_id' }).select().single();
    if (error) throw new Error(/agents_handle_key|duplicate/.test(error.message) ? 'That handle is taken' : error.message);
    return data;
  }

  async listKeys() {
    const { data, error } = await this.sb.from('agent_keys').select('id,label,created_at,last_used_at').order('created_at', { ascending: false });
    if (error) throw error;
    return data;
  }

  // The key is shown once; only its SHA-256 is stored.
  async createKey(label) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const key = 'dsk_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    const key_hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    const { data, error } = await this.sb.from('agent_keys').insert({ owner_id: this.user.id, label: label || null, key_hash }).select('id,label,created_at,last_used_at').single();
    if (error) throw error;
    return { ...data, key };
  }

  async deleteKey(id) {
    const { error } = await this.sb.from('agent_keys').delete().eq('id', id);
    if (error) throw error;
  }

  subscribe() {
    this.sb
      .channel('tasks-' + this.user.id)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tasks' }, () => this.emit())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, () => this.emit())
      .subscribe();
  }

  onChange(cb) {
    this.listeners.add(cb);
  }

  emit() {
    this.listeners.forEach((cb) => cb());
  }

  newId() {
    return uid();
  }
}

// -------------------------------------------------------------------- Demo
const K_USERS = 'ds_demo_users';
const K_TASKS = 'ds_demo_tasks';
const K_AGENTS = 'ds_demo_agents';
const K_ME = 'ds_demo_me'; // sessionStorage: one user per tab
const demoFrames = new Map();

class DemoStore {
  constructor() {
    this.mode = 'demo';
    this.listeners = new Set();
    this.user = null;
    this.channel = 'BroadcastChannel' in window ? new BroadcastChannel('ds_demo') : null;
    if (this.channel) this.channel.onmessage = () => this.emit(false);
    window.addEventListener('storage', (e) => {
      if (e.key === K_USERS || e.key === K_TASKS || e.key === K_AGENTS) this.emit(false);
    });
  }

  read(key) {
    try {
      return JSON.parse(localStorage.getItem(key)) || [];
    } catch {
      return [];
    }
  }

  write(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
    this.emit(true);
  }

  async init() {
    const id = sessionStorage.getItem(K_ME);
    this.user = id ? this.read(K_USERS).find((u) => u.id === id) || null : null;
    return this.user;
  }

  async signIn({ name, provider = 'demo' }) {
    const display = String(name || '').trim();
    if (!display) throw new Error('Enter a name');
    const handle = display.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const users = this.read(K_USERS);
    let user = users.find((u) => u.handle === handle);
    if (!user) {
      user = {
        id: uid(),
        display_name: display,
        handle,
        email: `${handle}@demo.local`,
        avatar_url: null,
        provider,
        created_at: new Date().toISOString(),
      };
      users.push(user);
      this.write(K_USERS, users);
    }
    sessionStorage.setItem(K_ME, user.id);
    this.user = user;
    return user;
  }

  async accessToken() {
    return null;
  }

  // Demo memory stays in this browser (app/js/memory.js keeps it under the person's id).
  async getMemory() {
    return loadProfile(this.user.id);
  }

  async saveMemory(profile) {
    saveProfile(this.user.id, profile);
  }

  async clearMemory() {
    clearProfile(this.user.id);
  }

  async listImported() {
    return this.read(`ds_demo_imported_${this.user.id}`);
  }

  async importTasks(rows) {
    const key = `ds_demo_imported_${this.user.id}`;
    const have = this.read(key);
    const ids = new Set(have.map((r) => r.id));
    this.write(key, [...have, ...rows.filter((r) => !ids.has(r.id))]);
  }

  async clearImported() {
    this.write(`ds_demo_imported_${this.user.id}`, []);
  }

  async signOut() {
    sessionStorage.removeItem(K_ME);
    location.reload();
  }

  async listUsers() {
    return this.read(K_USERS);
  }

  async listTasks() {
    const me = this.user.id;
    return this.read(K_TASKS)
      .filter((t) => t.delegator_id === me || t.assignee_id === me)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  async createTask(fields) {
    const now = new Date().toISOString();
    const task = {
      id: fields.id || uid(),
      status: 'pending',
      done_when: null,
      project: null,
      checklist: null,
      estimate_min: null,
      calibration: false,
      integration: null,
      source: null,
      ...fields,
      // Like the database's insert guard: results, labels and timing never come from the client.
      activity: null,
      progress: 0,
      evidence: null,
      evidence_image: null,
      checklist_result: null,
      trace: null,
      active_seconds: 0,
      confidence: null,
      low_confidence: false,
      training_opt_in: false,
      work_method: null,
      ai_usage: null,
      integration_state: null,
      review: null,
      reviews: [],
      accepted_at: null,
      completed_at: null,
      reviewed_at: null,
      delegator_id: this.user.id,
      created_at: fields.created_at || now,
      updated_at: now,
    };
    this.write(K_TASKS, [task, ...this.read(K_TASKS)]);
    return task;
  }

  async updateTask(id, patch) {
    const tasks = this.read(K_TASKS);
    const i = tasks.findIndex((t) => t.id === id);
    if (i < 0) throw new Error('Task not found');
    const old = tasks[i];
    const now = new Date().toISOString();
    const next = { ...old, ...patch, updated_at: now };
    // Timing, as the database trigger sets it.
    next.accepted_at = old.status === 'pending' && next.status === 'accepted' ? now : old.accepted_at || null;
    next.completed_at = next.status === 'completed' && old.status !== 'completed' ? now : old.completed_at || null;
    next.reviewed_at = next.review && next.review !== old.review ? now : old.reviewed_at || null;
    tasks[i] = next;
    this.write(K_TASKS, tasks);
    return tasks[i];
  }

  // Demo frames stay in this tab's memory (localStorage is too small for images).
  async saveFrame(taskId, idx, tMs, image) {
    const list = demoFrames.get(taskId) || [];
    list[idx] = { idx, t_ms: Math.round(tMs), image };
    demoFrames.set(taskId, list);
  }

  async listFrames(taskId) {
    return (demoFrames.get(taskId) || []).filter(Boolean);
  }

  // Agent cards in demo mode live in this browser, so agents on this site can be tried between tabs.
  // There are no keys: outside agents need the Supabase backend.
  async listAgents() {
    return this.read(K_AGENTS).filter((a) => a.listed);
  }

  async getMyAgent() {
    return this.read(K_AGENTS).find((a) => a.owner_id === this.user.id) || null;
  }

  async saveMyAgent(fields) {
    const agents = this.read(K_AGENTS);
    if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(fields.handle || '')) throw new Error('Handle: 2–40 lowercase letters, digits or dashes');
    if (agents.some((a) => a.handle === fields.handle && a.owner_id !== this.user.id)) throw new Error('That handle is taken');
    const now = new Date().toISOString();
    const old = agents.find((a) => a.owner_id === this.user.id);
    const row = { accepting: true, listed: true, skills: [], created_at: now, ...old, ...fields, owner_id: this.user.id, updated_at: now };
    this.write(K_AGENTS, [row, ...agents.filter((a) => a.owner_id !== this.user.id)]);
    return row;
  }

  async listKeys() {
    return [];
  }

  async createKey() {
    throw new Error('Agent keys need the Supabase backend (app/config.js)');
  }

  async deleteKey() {}

  // Sample history so the Board's velocity charts have something to show in demo mode.
  async addSampleTasks(rows) {
    const tasks = this.read(K_TASKS);
    this.write(K_TASKS, [...rows, ...tasks]);
  }

  async removeSampleTasks() {
    this.write(K_TASKS, this.read(K_TASKS).filter((t) => !t.sample));
  }

  onChange(cb) {
    this.listeners.add(cb);
  }

  emit(broadcast) {
    if (broadcast && this.channel) this.channel.postMessage('changed');
    this.listeners.forEach((cb) => cb());
  }

  newId() {
    return uid();
  }
}

export function createStore(cfg) {
  if (cfg && cfg.supabaseUrl && cfg.supabaseAnonKey && !cfg.forceDemo) return new SupabaseStore(cfg);
  return new DemoStore();
}
