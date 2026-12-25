# Learning to derive tasks from arbitrary actions

`/api/derive` turns a recorded stretch (browser actions from the extension, or a coding agent's log from the
connector) into the tasks it shows. Today that is one Claude prompt (`api/_lib/derive-core.js`), plus a rule-based
fallback with no model (`heuristicTasks` in `app/js/arbitrary.js`, `localTasks` in the connector). Neither learns:
nothing measures them, and nothing a person corrects flows back. This folder adds the missing loop:

```
Record     extension dev mode (browser) · connector `export` (Claude Code, Codex): timelines, kept locally
Label      gold      a person confirmed the tasks ("These tasks are right" in dev mode) or fixed them by hand
           silver    a strong model's answer: dev mode's stored tasks, or teacher.mjs over any timelines
           weak      rules over signals the log already has: requests start tasks, commits end and name them
           synthetic synth.py: generated sessions where every line's task is known exactly
Train      train.py: a small model that learns each decision from those labels (weights are a JSON file)
Measure    evaluate.py: every deriver on the same labeled sessions, including the live prompt and the fallback
Improve    sft export → fine-tune a small generative model; low-confidence sessions → a person → gold labels
```

## The problem, decomposed

Deriving tasks is four decisions, each learnable from a few hundred labeled sessions:

| Decision | Unit | Model | Unsupervised baseline |
|---|---|---|---|
| **Noise**: is this line part of any task? | line | logistic regression | hand-set weights |
| **Linking**: which open task does this line continue, or does it start a new one? Tasks interleave (tab switching), so this is clustering, decoded greedily in time order | line × open task | logistic regression, trained with teacher forcing | hand-set weights (same features) |
| **Completed**: did it reach its result? | task | logistic regression | "a result, commit or passing check appeared" |
| **Estimate**: minutes a skilled person would need | task | ridge on log minutes | none |
| **Title**: what the task was | task | extractive (commit message, request, finishing action) | same |

Features are the recorder's own structure: action kind, actor (`[Agent]`), site or source folder, words shared with
the task so far, files touched, time and line gaps, whether the task already showed its result, test outcomes. The
weights are linear, so the extension or the connector can run a trained model in JavaScript, without a server.

Titles are the weak point of anything extractive: a browser task's title ("Applied to the Staff Engineer role at
Acme") is rarely written anywhere in its lines. That part needs a generative model: `convert.py sft` writes the
labeled sessions as chat-format fine-tuning pairs for a small open model (a LoRA like `ml/train_lora.py`, on text).

## Results so far (synthetic data only)

800 synthetic sessions (half browser, half coding). The test split uses **task families never seen in training**
(paying bills, posting updates, research, writing docs, adding tests), so it measures generalization to new kinds
of work, not memorized templates.

```
                       pair_f1  task_f1  noise_acc  done_acc  est ≤2×  title_f1
heuristic (no labels)     0.59     0.45       0.90      0.91        —      0.28
trained                   0.78     0.90       0.88      0.95     0.53      0.43
repo local fallback       0.41     0.33       0.66      0.99*       —      0.30
```
\* on the few tasks it matched at all.

The local fallback scores lowest because of how it works: in the browser it makes one task per productive
action, and in coding one task per stretch. The learned linker fixes both. Learning curve: line grouping
levels off after about 25–50 labeled sessions, so more data of the same kind won't help. Better features or a
bigger model will. Estimates don't carry over to unseen kinds of work (51–85% within 2× from run to run). They
need a prior per site task, which `analyzeSite` already produces (typical minutes per site task), or a teacher.

**Synthetic results are an upper bound on structure, not a measure of real accuracy.** The real number comes from
gold labels: confirm 100–200 real dev-mode sessions, then run evaluate.py on them with the live prompt's answers
(teacher.mjs) alongside.

## Files

| File | What it does | Needs |
|---|---|---|
| `synth.py` | Synthetic sessions with exact labels, in both recorders' line formats; held-out families for the test split | Python 3.9+ |
| `model.py` | Line parser, features, the deriver (inference), the unsupervised baseline | Python 3.9+ |
| `train.py` | Fits noise, linking, completion and estimate models; tunes thresholds on the dev split | `pip install numpy scikit-learn` |
| `evaluate.py` | Pair/task F1, noise accuracy, completion, estimates, titles; by source and label tier; `--show N` prints sessions | Python 3.9+ |
| `convert.py` | `weak` (coding timelines → rule labels), `devmode` (dev-mode export → silver/gold), `teacher`, `sft` | Python 3.9+ |
| `teacher.mjs` | Runs the site's own derive prompt over timelines: silver labels, and the live model's score | `npm install`, `ANTHROPIC_API_KEY` |
| `repo_baseline.mjs` | The repository's current local fallback, as predictions for evaluate.py | Node 18+ |
| `demo.sh` | synth → train → evaluate, end to end | the above |

## Workflow

```bash
# Self-test: synthetic data, train, compare with the baselines
sh ml/derive/demo.sh

# Real coding sessions (on the computer where the agents run; nothing is sent)
node ~/.delegation/delegation-agent.mjs export --days 30 --out timelines.jsonl
python3 ml/derive/convert.py weak timelines.jsonl > weak.jsonl
ANTHROPIC_API_KEY=… node ml/derive/teacher.mjs < timelines.jsonl > teacher.jsonl
python3 ml/derive/convert.py teacher timelines.jsonl teacher.jsonl > silver.jsonl

# Real browser sessions: extension → Dev mode → tick "These tasks are right" on sessions you checked →
# "Export for training"
python3 ml/derive/convert.py devmode dev-sessions-*.jsonl > devmode.jsonl

# Train on everything, measure on the gold rows
python3 ml/derive/train.py synth.jsonl weak.jsonl silver.jsonl devmode.jsonl --out derive-weights.json
python3 ml/derive/evaluate.py devmode.jsonl --split all --weights derive-weights.json --predictions teacher.jsonl
```

Label tiers are weighted in training (gold 3, silver 1, weak and synthetic 0.7). The local fallback's own answers
are never used as labels: a model trained on them could only learn to copy the fallback.

## Dataset format (one session per line)

```jsonc
{
  "id": "synth-12",                    // unique; the split is a hash of it unless "split" is set
  "source": "browser",                 // or "coding"
  "minutes": 9,
  "lines": ["[+0] Opened \"Inbox (23)\" mail.example.com/inbox", "[+0] Checked checkbox \"\" › row …", …],
  "tasks": [{
    "title": "Archived 3 newsletters from the inbox",
    "lines": [0, 1, 2, 3],             // indices into lines; lines in no task are noise
    "completed": true,
    "estimate_min": 2,                 // null when unknown (weak labels)
    "kind": "task",                    // or "browsing"
    "method": "manual"                 // "ai" | "assisted" | "manual"
  }],
  "label": "gold",                     // gold | silver | weak | synthetic
  "split": "train"                     // train | dev | test
}
```

## Next steps

1. **Gold labels from real use.** Confirm sessions in dev mode, and let people fix a wrong task (merge, split, rename,
   untick "completed") instead of only removing it; each fix is a gold label. The `removed` flag on
   `arbitrary_tasks` is already a negative label for the server's tasks.
2. **Measure the live prompt** on those gold sessions with teacher.mjs. It is the baseline the trained model has to
   beat, or the teacher it learns from if it is better.
3. **Ship the trained model as the local fallback**: port `model.py`'s inference (about 150 lines) to
   `app/js/`, load `derive-weights.json`, and use it where `heuristicTasks` and `localTasks` run today.
4. **A generative deriver** fine-tuned on `convert.py sft` output (silver + gold), for titles and for sites
   nobody has labeled, with the linear model's line grouping as a check on it.
5. **Active learning**: send the sessions where the model is least sure (link probabilities near the threshold)
   to a person first.
