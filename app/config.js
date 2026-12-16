// Backend settings for the app.
//
// Leave these empty to run in demo mode (accounts and tasks stay in this browser).
// To turn on Google / GitHub sign-in and cross-device delegation, create a Supabase
// project, run supabase/schema.sql in it, and paste the project URL and the
// *anon public* key here. The anon key is safe to publish: row-level security in
// the schema decides what each signed-in user can read and change.
window.DELEGATION_CONFIG = {
  supabaseUrl: '',
  supabaseAnonKey: '',

  // The model that reads the assignee's screen and decides when the task is done.
  //   'auto'   Claude through /api/judge when the server has ANTHROPIC_API_KEY,
  //            otherwise the free open-source model below, run in the browser
  //   'claude' always use /api/judge
  //   'local'  always use the in-browser open-source model (no key, no tokens)
  judge: {
    provider: 'auto',
    endpoint: '/api/judge',
    localModel: 'HuggingFaceTB/SmolVLM-256M-Instruct',
    intervalSeconds: 8,
  },
};
