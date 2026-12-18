// Data layer: Supabase. Accounts are Google, GitHub or email-link sign-ins; tasks, memory and agent cards are
// Postgres tables with row rules (supabase/schema.sql), and changes arrive in real time.
//
//   init() -> user | null           signIn('google' | 'github')  signInWithEmail(email)  signOut()
//   listUsers()  listTasks()  createTask(fields)  updateTask(id, patch)
//   onChange(cb)  mode  ('supabase')
//   listAgents()  getMyAgent()  saveMyAgent(fields)        agent cards (A2A), see api/_lib/a2a.js
//   listKeys()  createKey(label) -> { key }  deleteKey(id)  agent keys
//   getMemory()  saveMemory(profile)  clearMemory()          memory (interests), kept with the account
//   listImported()  importTasks(rows)  clearImported()      finished tasks brought in from a bundle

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

// null when the site has no accounts set up: the app then shows how to set them up.
export function createStore(cfg) {
  return cfg && cfg.supabaseUrl && cfg.supabaseAnonKey ? new SupabaseStore(cfg) : null;
}
