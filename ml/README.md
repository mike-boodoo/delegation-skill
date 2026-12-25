# Judge evaluation and fine-tuning

This page is about the judge (is a delegated task done?). Learning to **derive** tasks from arbitrary recorded
actions (`/api/derive`, dev mode, the coding-agent connector) is in [`derive/`](derive/README.md).

The app's judge decides "is this task done?" from screenshots. Every task a person reviews becomes a
labeled example, so the judge can be measured and improved on real work:

```
Spec      checklist of visible outcomes, written when the task is delegated (api/spec.js or the catalog)
Capture   the screen share: verdict trace, active time, final frame, opted-in frames
Label     the delegator's approve / reject (naming the failed item) and the assignee's dispute;
          calibration tasks are faked on purpose and always count as "not done"
Train     train_lora.py: LoRA fine-tune of a small open vision model on those labels
Loop      eval_judges.py: compare the live judge and the fine-tuned one on held-out workers;
          low-confidence completions go to a person, and their verdicts become new labels
```

## Files

| File | What it does | Needs |
|---|---|---|
| `eval_judges.py` | Accuracy, precision, recall, false-accept rate, fake-catch rate, per category and per held-out worker, a confidence threshold for a false-accept budget, checklist misses | Python 3.9+, nothing else |
| `train_lora.py prepare` | Decodes screenshots and builds yes/no examples, split so some workers are only in eval | Python 3.9+ |
| `train_lora.py train` | LoRA fine-tune (default base: SmolVLM-256M-Instruct, the model the app already runs in the browser) | GPU, `pip install torch transformers peft pillow` |
| `train_lora.py predict` | Scores the held-out split; output plugs into `eval_judges.py --predictions` | same |

`eval_judges.py`, `prepare` and `train --dry-run` are tested against data exported from the app.
`train` and `predict` follow the transformers/peft APIs but have not been run here (no GPU).
Running the adapter in the browser would also need an ONNX export for Transformers.js, which is not automated.

## Workflow

```bash
# 1. In the app: Board -> Export labeled data  (judge-labels-YYYY-MM-DD.jsonl)
python3 ml/eval_judges.py judge-labels.jsonl            # how good is the live judge?

# 2. Fine-tune and compare on workers the model never saw
python3 ml/train_lora.py prepare judge-labels.jsonl data/
python3 ml/train_lora.py train data/ --output adapter/
python3 ml/train_lora.py predict data/ --adapter adapter/ --out lora.jsonl
python3 ml/train_lora.py predict data/ --name base --out base.jsonl     # the untuned base model
python3 ml/eval_judges.py judge-labels.jsonl --predictions lora.jsonl base.jsonl
```

Self-test without any data: `python3 ml/eval_judges.py --synthetic 300`.

Rows marked `sample` (the demo's synthetic history) are skipped unless you pass `--include-sample`.

## Export format (one JSON object per line)

```jsonc
{
  "task_id": "…", "title": "Make a to-do app", "project": "Launch",
  "checklist": ["A to-do list app is rendered", "At least three items are listed", "One item is checked off"],
  "done_when": "…", "estimate_min": 45,
  "calibration": false,                 // true = assignee was asked to fake it
  "assignee": "<user id>",              // for hold-out-by-worker splits
  "label": {
    "done": true,                       // ground truth: approved and not calibration
    "review": "approved",               // approved | rejected | disputed
    "failed_item": null,                // index into checklist from the last rejection
    "note": null,
    "history": [{ "at": "…", "by": "…", "verdict": "rejected", "item": 1, "note": "…" }, …]
  },
  "judge": {
    "accepted": true,                   // the judge completed it (vs. the assignee submitting a calibration fake)
    "confidence": 0.85, "low_confidence": false,
    "checklist": [{ "met": true, "evidence": "…" }, …],
    "evidence": "…"
  },
  "active_seconds": 1830,
  "timing": { "created": "…", "accepted": "…", "completed": "…", "reviewed": "…" },
  "trace": [{ "t": "…", "activity": "…", "progress": 40, "completed": false, "confidence": 0.3, "met": [1, 0, 0] }, …],
  "evidence_image": "data:image/jpeg;base64,…",   // final frame
  "frames": [{ "t_ms": 30000, "image": "data:image/jpeg;base64,…" }, …]   // only with the assignee's opt-in
}
```

## The cheapest test worth running

Before building more, find out whether a judge can tell done from not-done on your kind of work:

1. Pick one category (software builds are the easiest start: the result is on screen and "works" is visible).
2. Run about **200 tasks** through the app with a handful of different people. Tick **Calibration** on about
   **a third** of them, so those assignees fake it.
3. Review every completion honestly, naming the failed item when you reject.
4. Export and run `eval_judges.py`. The numbers that matter:
   - **false-accept rate** (unearned "done"), and **fakes caught**: if the judge is fooled by a static screenshot
     of a to-do app, screen-reading alone isn't enough for that category;
   - **held-out workers**: if accuracy drops on people the threshold wasn't tuned on, the judge learned people,
     not work;
   - **checklist misses**: which items the judge marks met when they aren't, which says what to add to the spec.
5. Only then fine-tune, and keep the comparison on held-out workers.

Categories with no artifact on screen (a workout, an errand) need a different capture (camera, sensor data)
and aren't covered by this pipeline.
