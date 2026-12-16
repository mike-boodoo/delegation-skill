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

  async accessToken() {
    const { data } = await this.sb.auth.getSession();
    return data.session?.access_token || null;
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
const K_ME = 'ds_demo_me'; // sessionStorage: one user per tab

class DemoStore {
  constructor() {
    this.mode = 'demo';
    this.listeners = new Set();
    this.user = null;
    this.channel = 'BroadcastChannel' in window ? new BroadcastChannel('ds_demo') : null;
    if (this.channel) this.channel.onmessage = () => this.emit(false);
    window.addEventListener('storage', (e) => {
      if (e.key === K_USERS || e.key === K_TASKS) this.emit(false);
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
      activity: null,
      progress: 0,
      evidence: null,
      evidence_image: null,
      ...fields,
      delegator_id: this.user.id,
      created_at: now,
      updated_at: now,
    };
    this.write(K_TASKS, [task, ...this.read(K_TASKS)]);
    return task;
  }

  async updateTask(id, patch) {
    const tasks = this.read(K_TASKS);
    const i = tasks.findIndex((t) => t.id === id);
    if (i < 0) throw new Error('Task not found');
    tasks[i] = { ...tasks[i], ...patch, updated_at: new Date().toISOString() };
    this.write(K_TASKS, tasks);
    return tasks[i];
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
