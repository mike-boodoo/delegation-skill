// Watches the assignee's screen while they work.
//
// BrowserWatcher reads the app's built-in browser directly (page text and activity
// for same-origin pages). ScreenWatcher is the fallback: the browser cannot read other
// websites' content, so the assignee shares a tab, window or screen with the standard
// screen-share prompt. Every few seconds we
// grab a frame, skip it if nothing changed, and ask the judge what is going on.
// The task is marked complete only after the judge says "done" on consecutive
// frames with enough confidence, so one optimistic glance is not enough.
//
// Completion rules (every checklist item must be met in each counted verdict):
//   - confidence >= 0.7 on two verdicts in a row, or >= 0.92 once     -> complete
//   - 0.5 <= confidence < 0.7 on three verdicts in a row             -> complete, flagged
//     low_confidence so the delegator's review is the deciding label (the "route to a human" path)
//
// Also measured: active time (seconds the screen was shared and sampled) and a
// trace of verdicts with timestamps, which feed velocity and the judge's training data.

const SAMPLE_W = 32;
const SAMPLE_H = 18;

// Applies the completion rules above to one verdict; shared by both watchers.
// Returns { finished, lowConfidence, unsure } and updates the watcher's streaks and trace.
function applyVerdict(w, verdict, t) {
  w.history.push(verdict.activity);
  const results = Array.isArray(verdict.checklist) ? verdict.checklist : [];
  // A judge that returns no per-item results is judged on its overall verdict alone.
  const allMet = !w.checklist.length || !results.length ||
    (results.length === w.checklist.length && results.every((c) => c.met));
  const done = verdict.completed && allMet;
  const confident = done && verdict.confidence >= 0.7;
  const unsure = done && !confident && verdict.confidence >= 0.5;
  w.streak = confident ? w.streak + 1 : 0;
  w.lowStreak = unsure ? w.lowStreak + 1 : 0;
  w.trace.push({
    t: new Date(t).toISOString(),
    activity: verdict.activity.slice(0, 160),
    progress: verdict.progress,
    completed: done,
    confidence: Math.round(verdict.confidence * 100) / 100,
    met: results.map((c) => (c.met ? 1 : 0)),
  });
  if (w.trace.length > 200) w.trace.splice(0, w.trace.length - 200);
  const finished = w.streak >= 2 || (confident && verdict.confidence >= 0.92) || w.lowStreak >= 3;
  return { finished, lowConfidence: !confident, unsure: w.lowStreak > 0 };
}

// Reads the built-in browser (same-origin page text and activity) instead of a screen share.
export class BrowserWatcher {
  constructor({ judge, task, doneWhen, checklist = [], browser, intervalMs = 8000, activeSeconds = 0, trace = [],
    onFrame, onVerdict, onComplete, onError, onStop }) {
    Object.assign(this, { judge, task, doneWhen, checklist, browser, intervalMs, onFrame, onVerdict, onComplete, onError, onStop });
    this.history = [];
    this.streak = 0;
    this.lowStreak = 0;
    this.activeSeconds = activeSeconds; // carried over from earlier sessions
    this.trace = Array.isArray(trace) ? trace.slice(-200) : [];
    this.busy = false;
    this.running = false;
    this.lastTranscript = '';
  }

  async start() {
    this.running = true;
    this.observed = [];
    this.startedAt = Date.now();
    this.lastTickAt = this.startedAt;
    this.attachToFrame();
    this.ticker = setInterval(() => this.tick(), this.intervalMs);
    await this.tick();
  }

  attachToFrame() {
    this.frameLoadHandler = () => {
      this.observeFrameDocument();
      this.observed.push(`Navigated/loaded ${this.browser.src}`);
    };
    this.browser.addEventListener('load', this.frameLoadHandler);
    this.observeFrameDocument();
  }

  observeFrameDocument() {
    try {
      const doc = this.browser.contentDocument;
      if (!doc || this.observedDocument === doc) return;
      this.observedDocument = doc;
      const record = (event) => {
        if (event.type === 'keydown') this.observed.push(`Key: ${event.key}`);
        if (event.type === 'input') this.observed.push(`Edited: ${event.target?.name || event.target?.id || event.target?.tagName || 'field'}`);
        if (this.observed.length > 100) this.observed = this.observed.slice(-100);
      };
      doc.addEventListener('keydown', record, true);
      doc.addEventListener('input', record, true);
    } catch {
      // Cross-origin iframe contents are intentionally inaccessible to web apps.
    }
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    clearInterval(this.ticker);
    this.browser.removeEventListener('load', this.frameLoadHandler);
    this.onStop?.();
  }

  transcript() {
    let text = '';
    try {
      const doc = this.browser.contentDocument;
      if (doc) {
        text = [
          `Title: ${doc.title}`,
          `URL: ${this.browser.src}`,
          doc.body?.innerText?.slice(0, 8000) || '',
        ].filter(Boolean).join('\n');
      }
    } catch {
      text = `Built-in browser URL: ${this.browser.src}\nPage contents are cross-origin and cannot be read by this web app.`;
    }
    const activity = this.observed.splice(0).join('\n');
    return [text, activity ? `Recent browser activity:\n${activity}` : ''].filter(Boolean).join('\n\n').slice(0, 12000);
  }

  async tick() {
    if (!this.running) return;
    const now = Date.now();
    const gap = (now - this.lastTickAt) / 1000;
    if (gap > 0 && gap < 60) this.activeSeconds += gap;
    this.lastTickAt = now;
    if (this.busy) return;
    const transcript = this.transcript();
    // Re-check unchanged text only while a "done" verdict needs confirming.
    if (!transcript || (transcript === this.lastTranscript && this.streak === 0 && this.lowStreak === 0)) return;
    this.lastTranscript = transcript;
    this.busy = true;
    this.onFrame?.(null, transcript);
    try {
      const verdict = await this.judge.judge({
        task: this.task, doneWhen: this.doneWhen, checklist: this.checklist, text: transcript, history: this.history.slice(-5),
      });
      if (!this.running) return;
      const { finished, lowConfidence, unsure } = applyVerdict(this, verdict, now);
      this.onVerdict?.(verdict, this.streak || this.lowStreak, unsure);
      if (finished) {
        this.stop();
        this.onComplete?.(verdict, null, { lowConfidence });
      }
    } catch (e) {
      this.onError?.(e);
    } finally {
      this.busy = false;
    }
  }
}

export class ScreenWatcher {
  constructor({ judge, task, doneWhen, checklist = [], intervalMs = 8000, activeSeconds = 0, trace = [],
    onFrame, onVerdict, onComplete, onError, onStop, onSample }) {
    Object.assign(this, { judge, task, doneWhen, checklist, intervalMs, onFrame, onVerdict, onComplete, onError, onStop, onSample });
    this.history = [];
    this.streak = 0;
    this.lowStreak = 0;
    this.activeSeconds = activeSeconds; // carried over from earlier sharing sessions
    this.trace = Array.isArray(trace) ? trace.slice(-200) : [];
    this.lastTickAt = 0;
    this.busy = false;
    this.lastSig = null;
    this.lastJudgedAt = 0;
  }

  async start() {
    this.stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 2 },
      audio: false,
      selfBrowserSurface: 'include',
      surfaceSwitching: 'include',
    });
    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.srcObject = this.stream;
    await this.video.play();
    this.stream.getVideoTracks()[0].addEventListener('ended', () => this.stop());
    // The assignee usually works in another tab, where page timers are throttled;
    // a worker-driven tick keeps sampling on schedule.
    const src = 'setInterval(() => postMessage(0), 2000)';
    this.ticker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    this.ticker.onmessage = () => this.tick();
    this.startedAt = Date.now();
    this.lastTickAt = this.startedAt;
    this.tick();
    return this.stream;
  }

  stop() {
    if (!this.stream) return;
    this.ticker?.terminate();
    this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.onStop?.();
  }

  get running() {
    return Boolean(this.stream);
  }

  // Grab the current frame as a JPEG data URL, at most `maxW` wide.
  capture(maxW = 1280, quality = 0.7) {
    const v = this.video;
    if (!v || !v.videoWidth) return null;
    const scale = Math.min(1, maxW / v.videoWidth);
    const c = document.createElement('canvas');
    c.width = Math.round(v.videoWidth * scale);
    c.height = Math.round(v.videoHeight * scale);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', quality);
  }

  // Tiny grayscale fingerprint used to skip frames where nothing changed.
  signature() {
    const c = document.createElement('canvas');
    c.width = SAMPLE_W;
    c.height = SAMPLE_H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(this.video, 0, 0, SAMPLE_W, SAMPLE_H);
    const px = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
    const sig = new Uint8Array(SAMPLE_W * SAMPLE_H);
    for (let i = 0; i < sig.length; i++) sig[i] = (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3;
    return sig;
  }

  changedSince(sig) {
    if (!this.lastSig) return true;
    let diff = 0;
    for (let i = 0; i < sig.length; i++) diff += Math.abs(sig[i] - this.lastSig[i]);
    return diff / sig.length > 1.5;
  }

  async tick() {
    if (!this.running) return;
    const now = Date.now();
    // Count active time; a gap longer than a minute means the tab or machine slept.
    const gap = (now - this.lastTickAt) / 1000;
    if (gap > 0 && gap < 60) this.activeSeconds += gap;
    this.lastTickAt = now;
    if (this.busy || !this.video.videoWidth) return;
    if (now - this.lastJudgedAt < this.intervalMs) return;
    const sig = this.signature();
    // Re-check an unchanged screen only while a "done" verdict needs confirming.
    if (!this.changedSince(sig) && this.streak === 0 && this.lowStreak === 0 && this.history.length) return;
    this.busy = true;
    this.lastJudgedAt = now;
    this.lastSig = sig;
    const image = this.capture();
    this.onFrame?.(image);
    const t = Date.now();
    this.onSample?.(() => this.capture(480, 0.5), t);
    try {
      const verdict = await this.judge.judge({
        task: this.task, doneWhen: this.doneWhen, checklist: this.checklist, image, history: this.history.slice(-5),
      });
      if (!this.running) return;
      const { finished, lowConfidence, unsure } = applyVerdict(this, verdict, t);
      this.onVerdict?.(verdict, this.streak || this.lowStreak, unsure);
      if (finished) {
        const evidenceImage = this.capture(800, 0.6);
        this.stop();
        this.onComplete?.(verdict, evidenceImage, { lowConfidence });
      }
    } catch (e) {
      this.onError?.(e);
    } finally {
      this.busy = false;
    }
  }
}
