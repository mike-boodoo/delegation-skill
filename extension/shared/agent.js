// Copied from app/js/agent.js by extension/sync-shared.sh; edit the original.
// The AI agent that does delegated work in the built-in browser.
//
// The person types what they want; this loop asks /api/agent for the next step, carries
// out its tool calls on the page (through the recorder in the page, see
// browser-recorder.js), and sends back what the page looks like now: its address, a
// numbered list of buttons, links and fields, its text and an image. The model's replies
// go back unchanged, and the conversation only ever grows.

const MAX_STEPS = 30;

export class BrowserAgent {
  // browser: { observe(), act(action), navigate(url), createPage(title, html) } - all async
  constructor({ endpoint = '/api/agent', getToken, browser, onLog, onUsage }) {
    Object.assign(this, { endpoint, getToken, browser, onLog, onUsage });
    this.running = false;
  }

  stop() {
    this.stopped = true;
  }

  async observation() {
    const s = await this.browser.observe();
    if (!s) return [{ type: 'text', text: 'No page is open. Use navigate to open a site, or create_page to build one.' }];
    const text = [
      `Page: ${s.title || '(untitled)'}`,
      `Address: ${s.url}`,
      `Elements you can act on:\n${(s.elements || []).join('\n') || '(none)'}`,
      `Visible text:\n${(s.text || '').slice(0, 6000) || '(empty)'}`,
    ].join('\n\n');
    const blocks = [{ type: 'text', text }];
    const m = /^data:(image\/jpeg|image\/png);base64,(.+)$/.exec(s.image || '');
    if (m) blocks.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
    return blocks;
  }

  async step(messages) {
    const token = await this.getToken?.();
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ messages }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body.error || (res.status === 404 ? 'The AI agent (/api/agent) isn’t deployed' : `Agent failed (${res.status})`));
    }
    return body;
  }

  async exec(use) {
    const i = use.input || {};
    switch (use.name) {
      case 'navigate':
        return this.browser.navigate(String(i.url || ''));
      case 'create_page':
        return this.browser.createPage(String(i.title || 'New page'), String(i.html || ''));
      case 'click':
      case 'type':
      case 'select':
        return this.browser.act({ action: use.name, ref: i.ref, text: i.text, submit: Boolean(i.submit), value: i.value });
      case 'press_key':
        return this.browser.act({ action: 'key', key: String(i.key || '') });
      case 'scroll':
        return this.browser.act({ action: 'scroll', direction: i.direction === 'up' ? 'up' : 'down' });
      default:
        return { ok: false, note: `Unknown tool ${use.name}` };
    }
  }

  // Runs until the model stops calling tools, MAX_STEPS, or stop(). Returns its last words.
  async run(request, { task, doneWhen, checklist } = {}) {
    if (this.running) throw new Error('The agent is already working');
    this.running = true;
    this.stopped = false;
    const context =
      (task ? `Delegated task: ${task}\n` : '') +
      (doneWhen ? `Done when: ${doneWhen}\n` : '') +
      (checklist?.length ? `Checklist:\n${checklist.map((x, n) => `${n + 1}. ${x}`).join('\n')}\n` : '');
    const messages = [
      { role: 'user', content: [{ type: 'text', text: `${context}\nRequest from the person: ${request}` }, ...(await this.observation())] },
    ];
    let last = '';
    try {
      for (let n = 0; n < MAX_STEPS; n++) {
        if (this.stopped) return 'Stopped.';
        this.onLog?.({ kind: 'thinking' });
        const r = await this.step(messages);
        messages.push({ role: 'assistant', content: r.content });
        this.onUsage?.(r.usage, r.model);
        const said = r.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (said) {
          last = said;
          this.onLog?.({ kind: 'say', text: said });
        }
        const uses = r.content.filter((b) => b.type === 'tool_use');
        if (r.stop_reason === 'refusal') return last || 'The model declined this request.';
        if (r.stop_reason !== 'tool_use' || !uses.length) return last || 'Done.';
        const results = [];
        for (const use of uses) {
          if (this.stopped) {
            results.push({ type: 'tool_result', tool_use_id: use.id, content: [{ type: 'text', text: 'Stopped by the person.' }], is_error: true });
            continue;
          }
          this.onLog?.({ kind: 'act', tool: use.name, input: use.input });
          let out;
          try {
            out = (await this.exec(use)) || { ok: true };
          } catch (e) {
            out = { ok: false, note: e.message };
          }
          if (!out.ok) this.onLog?.({ kind: 'error', text: out.note });
          results.push({
            type: 'tool_result',
            tool_use_id: use.id,
            content: [{ type: 'text', text: out.ok ? out.note || 'Done.' : `Failed: ${out.note || 'unknown error'}` }],
            ...(out.ok ? {} : { is_error: true }),
          });
        }
        // The page as it is now goes with the last result.
        results[results.length - 1].content.push(...(await this.observation()));
        messages.push({ role: 'user', content: results });
      }
      return last || `Stopped after ${MAX_STEPS} steps.`;
    } finally {
      this.running = false;
    }
  }
}
