// Web Worker: runs an open-source vision-language model (SmolVLM by default)
// entirely in the browser with Transformers.js. No API key, no tokens.
//
// Small models are not reliable at strict JSON, so the worker asks two short
// questions and builds the verdict itself:
//   1. "Describe what the person is doing on this screen."
//   2. "Does the screen show <task> finished and working? Answer yes or no."

import {
  AutoProcessor,
  AutoModelForVision2Seq,
  RawImage,
} from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3';

let processor;
let model;

const status = (text) => self.postMessage({ type: 'status', text });

async function load(modelId) {
  if (model) return;
  const device = (await navigator.gpu?.requestAdapter?.()) ? 'webgpu' : 'wasm';
  status(`Downloading ${modelId.split('/').pop()} (first time only)…`);
  processor = await AutoProcessor.from_pretrained(modelId);
  model = await AutoModelForVision2Seq.from_pretrained(modelId, {
    dtype: { embed_tokens: 'fp16', vision_encoder: 'q4', decoder_model_merged: 'q4' },
    device,
    progress_callback: (p) => {
      if (p.status === 'progress' && p.total) status(`Loading model… ${Math.round((p.loaded / p.total) * 100)}%`);
    },
  });
  status(`Model ready (${device})`);
}

async function ask(image, question, maxTokens) {
  const messages = [{ role: 'user', content: [{ type: 'image' }, { type: 'text', text: question }] }];
  const prompt = processor.apply_chat_template(messages, { add_generation_prompt: true });
  const inputs = await processor(prompt, [image]);
  const out = await model.generate({ ...inputs, max_new_tokens: maxTokens, do_sample: false });
  const [text] = processor.batch_decode(out.slice(null, [inputs.input_ids.dims.at(-1), null]), {
    skip_special_tokens: true,
  });
  return text.trim();
}

async function judge(task, doneWhen, checklist, dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  const image = await RawImage.fromBlob(blob);
  const activity = await ask(image, 'In one sentence, describe what the person is doing on this screen.', 60);
  const answer = await ask(
    image,
    `The person was asked to: "${task}".` +
      (doneWhen ? ` It is done when: ${doneWhen}` : '') +
      ' Does this screen show that task finished and working? Answer only yes or no.',
    4,
  );
  const yes = /^\s*yes/i.test(answer);
  // Check items one by one only once the whole looks done (each question costs a generation).
  const items = [];
  for (const item of yes ? checklist || [] : []) {
    const a = await ask(image, `Does this screen show: "${item}"? Answer only yes or no.`, 4);
    items.push({ met: /^\s*yes/i.test(a), evidence: `Model answered "${a}"` });
  }
  const allMet = items.every((c) => c.met);
  const met = items.filter((c) => c.met).length;
  return {
    activity,
    progress: yes ? (items.length ? Math.round(50 + (50 * met) / items.length) : 100) : 50,
    completed: yes && allMet,
    confidence: yes ? (allMet ? 0.75 : 0.6) : 0.5,
    evidence: yes ? `Model answered "${answer}" for: ${activity}` : '',
    checklist: (checklist || []).map((_, i) => items[i] || { met: false, evidence: 'Not checked yet' }),
  };
}

async function judgeText(task, doneWhen, checklist, text) {
  const prompt = processor.apply_chat_template(
    [{ role: 'user', content: [{ type: 'text', text: `Built-in browser state:\n${text.slice(0, 12000)}\n\nTask: ${task}\n${doneWhen ? `Done when: ${doneWhen}\n` : ''}Describe what is happening and whether the task is finished. Answer with activity only.` }] }],
    { add_generation_prompt: true },
  );
  const inputs = await processor(prompt);
  const out = await model.generate({ ...inputs, max_new_tokens: 120, do_sample: false });
  const [answer] = processor.batch_decode(out.slice(null, [inputs.input_ids.dims.at(-1), null]), { skip_special_tokens: true });
  const completed = !(checklist || []).length && /\b(finished|complete|done)\b/i.test(answer) && /\b(yes|finished|complete|done)\b/i.test(answer);
  return {
    activity: answer.trim().slice(0, 300),
    progress: completed ? 100 : 50,
    completed,
    confidence: completed ? 0.65 : 0.5,
    evidence: answer.trim().slice(0, 500),
    // Text mode can't check items one by one; a checklist keeps the task open for review.
    checklist: (checklist || []).map(() => ({ met: false, evidence: 'Not checked in text mode' })),
  };
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'load') {
      await load(data.model);
      self.postMessage({ type: 'result', id: data.id, result: true });
    } else if (data.type === 'judge') {
      self.postMessage({
        type: 'result',
        id: data.id,
        result: data.image
          ? await judge(data.task, data.doneWhen, data.checklist, data.image)
          : await judgeText(data.task, data.doneWhen, data.checklist, data.text || ''),
      });
    }
  } catch (e) {
    self.postMessage({ type: 'error', id: data.id, error: e.message || String(e) });
  }
};
