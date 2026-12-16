// Thin wrapper around the browser's Web Speech API.
// Speech recognition runs in Chrome, Edge and Safari; elsewhere the assistant
// falls back to typed commands. Speech synthesis is used for spoken replies.

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;

export const speechSupported = Boolean(Recognition);

export class Listener {
  constructor({ onInterim, onFinal, onState }) {
    this.onInterim = onInterim;
    this.onFinal = onFinal;
    this.onState = onState;
    this.active = false;
    this.paused = false;
    this.rec = null;
  }

  start() {
    if (!speechSupported || this.active) return;
    this.active = true;
    this.paused = false;
    this.spawn();
    this.onState('listening');
  }

  stop() {
    this.active = false;
    if (this.rec) this.rec.abort();
    this.rec = null;
    this.onState('off');
  }

  // Stop listening while the assistant talks, so it does not hear itself.
  pause() {
    this.paused = true;
    if (this.rec) this.rec.abort();
  }

  resume() {
    if (!this.active) return;
    this.paused = false;
    if (!this.rec) this.spawn();
    this.onState('listening');
  }

  spawn() {
    const rec = new Recognition();
    rec.lang = navigator.language || 'en-US';
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) this.onFinal(r[0].transcript.trim());
        else interim += r[0].transcript;
      }
      this.onInterim(interim.trim());
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        this.active = false;
        this.onState('denied');
      }
    };
    // Browsers end recognition after silence; restart while the assistant is on.
    rec.onend = () => {
      this.rec = null;
      if (this.active && !this.paused) setTimeout(() => this.active && !this.paused && !this.rec && this.spawn(), 250);
    };
    this.rec = rec;
    try {
      rec.start();
    } catch {
      /* already started */
    }
  }
}

export function speak(text) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window) || !text) return resolve();
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.05;
    u.onend = resolve;
    u.onerror = resolve;
    window.speechSynthesis.speak(u);
    // Some browsers never fire onend; do not hang the conversation.
    setTimeout(resolve, 400 + text.length * 90);
  });
}
