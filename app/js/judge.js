// The "judge" looks at one screenshot of the assignee's screen and reports what
// they are doing and whether the delegated task is finished.
//
// Backends:
//   claude  POST /api/judge  (Vercel function, Claude vision; needs ANTHROPIC_API_KEY on the server)
//   local   open-source vision model (SmolVLM) running in this browser via Transformers.js,
//           no API key and no tokens; downloads the model once (~250 MB), WebGPU if available.
//   auto    claude when the server reports it is configured, otherwise local.
//
// Every backend resolves to the same verdict shape:
//   { activity: string, progress: 0-100, completed: boolean, confidence: 0-1, evidence: string,
//     checklist: [{ met: boolean, evidence: string }] }  (one entry per checklist item, may be empty)

export function clampVerdict(v) {
  const num = (x, lo, hi, d) => (Number.isFinite(+x) ? Math.min(hi, Math.max(lo, +x)) : d);
  return {
    activity: String(v?.activity || '').slice(0, 300),
    progress: Math.round(num(v?.progress, 0, 100, 0)),
    completed: Boolean(v?.completed),
    confidence: num(v?.confidence, 0, 1, 0),
    evidence: String(v?.evidence || '').slice(0, 500),
    checklist: (Array.isArray(v?.checklist) ? v.checklist : []).slice(0, 8)
      .map((c) => ({ met: Boolean(c?.met), evidence: String(c?.evidence || '').slice(0, 200) })),
  };
}

class ClaudeJudge {
  constructor(endpoint, getToken) {
    this.name = 'Claude (cloud)';
    this.endpoint = endpoint;
    this.getToken = getToken;
  }

  async ready() {}

  async judge({ task, doneWhen, checklist, image, text, history }) {
    const token = await this.getToken?.();
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ task, doneWhen, checklist, image, text, history }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Judge failed (${res.status})`);
    return clampVerdict(body);
  }
}

class LocalJudge {
  constructor(model, onStatus) {
    this.name = `${model.split('/').pop()} (in-browser)`;
    this.model = model;
    this.onStatus = onStatus;
    this.pending = new Map();
    this.seq = 0;
  }

  ready() {
    if (this.loading) return this.loading;
    this.worker = new Worker(new URL('./local-vlm-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data }) => {
      if (data.type === 'status') this.onStatus?.(data.text);
      const p = this.pending.get(data.id);
      if (!p) return;
      this.pending.delete(data.id);
      data.type === 'error' ? p.reject(new Error(data.error)) : p.resolve(data.result);
    };
    this.loading = this.call({ type: 'load', model: this.model });
    return this.loading;
  }

  call(msg) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...msg, id });
    });
  }

  async judge({ task, doneWhen, checklist, image, text }) {
    await this.ready();
    return clampVerdict(await this.call({ type: 'judge', task, doneWhen, checklist, image, text }));
  }
}

export async function createJudge(cfg = {}, { getToken, onStatus } = {}) {
  const provider = cfg.provider || 'auto';
  const endpoint = cfg.endpoint || '/api/judge';
  const local = () => new LocalJudge(cfg.localModel || 'HuggingFaceTB/SmolVLM-256M-Instruct', onStatus);
  if (provider === 'claude') return new ClaudeJudge(endpoint, getToken);
  if (provider === 'local') return local();
  try {
    const res = await fetch(endpoint, { method: 'GET' });
    const info = await res.json();
    if (res.ok && info.configured) return new ClaudeJudge(endpoint, getToken);
  } catch {
    /* no server function (e.g. static hosting): use the local model */
  }
  return local();
}
