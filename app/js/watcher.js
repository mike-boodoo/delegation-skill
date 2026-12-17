// Watches the assignee's screen while they work.
//
// The browser cannot read other websites' content, so the assignee shares a tab,
// window or screen with the standard screen-share prompt. Every few seconds we
// grab a frame, skip it if nothing changed, and ask the judge what is going on.
// The task is marked complete only after the judge says "done" on consecutive
// frames with enough confidence, so one optimistic glance is not enough.

const SAMPLE_W = 32;
const SAMPLE_H = 18;

export class BrowserWatcher {
  constructor({ judge, task, browser, intervalMs = 8000, onFrame, onVerdict, onComplete, onError, onStop }) {
    Object.assign(this, { judge, task, browser, intervalMs, onFrame, onVerdict, onComplete, onError, onStop });
    this.history = [];
    this.streak = 0;
    this.busy = false;
    this.running = false;
    this.lastTranscript = '';
  }

  async start() {
    this.running = true;
    this.observed = [];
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
    if (!this.running || this.busy) return;
    const transcript = this.transcript();
    if (!transcript || transcript === this.lastTranscript) return;
    this.lastTranscript = transcript;
    this.busy = true;
    this.onFrame?.(null, transcript);
    try {
      const verdict = await this.judge.judge({ task: this.task, text: transcript, history: this.history.slice(-5) });
      if (!this.running) return;
      this.history.push(verdict.activity);
      const confident = verdict.completed && verdict.confidence >= 0.7;
      this.streak = confident ? this.streak + 1 : 0;
      this.onVerdict?.(verdict, this.streak);
      if (this.streak >= 2 || (confident && verdict.confidence >= 0.92)) {
        this.stop();
        this.onComplete?.(verdict, null);
      }
    } catch (e) {
      this.onError?.(e);
    } finally {
      this.busy = false;
    }
  }
}

export class ScreenWatcher {
  constructor({ judge, task, intervalMs = 8000, onFrame, onVerdict, onComplete, onError, onStop }) {
    Object.assign(this, { judge, task, intervalMs, onFrame, onVerdict, onComplete, onError, onStop });
    this.history = [];
    this.streak = 0;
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
    if (!this.running || this.busy || !this.video.videoWidth) return;
    const now = Date.now();
    if (now - this.lastJudgedAt < this.intervalMs) return;
    const sig = this.signature();
    // Re-check an unchanged screen only while a "done" verdict needs confirming.
    if (!this.changedSince(sig) && this.streak === 0 && this.history.length) return;
    this.busy = true;
    this.lastJudgedAt = now;
    this.lastSig = sig;
    const image = this.capture();
    this.onFrame?.(image);
    try {
      const verdict = await this.judge.judge({ task: this.task, image, history: this.history.slice(-5) });
      if (!this.running) return;
      this.history.push(verdict.activity);
      const confident = verdict.completed && verdict.confidence >= 0.7;
      this.streak = confident ? this.streak + 1 : 0;
      this.onVerdict?.(verdict, this.streak);
      if (this.streak >= 2 || (confident && verdict.confidence >= 0.92)) {
        const evidenceImage = this.capture(800, 0.6);
        this.stop();
        this.onComplete?.(verdict, evidenceImage);
      }
    } catch (e) {
      this.onError?.(e);
    } finally {
      this.busy = false;
    }
  }
}
