// Asks for the microphone in a normal tab: a side panel can't show Chrome's permission prompt.
const msg = document.getElementById('msg');
navigator.mediaDevices
  .getUserMedia({ audio: true })
  .then((s) => {
    s.getTracks().forEach((t) => t.stop());
    msg.textContent = 'Done. You can close this tab and press 🎤 in the side panel.';
    setTimeout(() => window.close(), 2500);
  })
  .catch((e) => {
    msg.textContent = e.name === 'NotFoundError'
      ? 'No microphone was found. Plug one in and try again, or type instead.'
      : `The microphone wasn’t allowed (${e.name}). To change that, click the icon at the left of the address bar, or type instead.`;
  });
