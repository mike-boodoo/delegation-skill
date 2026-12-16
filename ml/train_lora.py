#!/usr/bin/env python3
"""Fine-tune a small open vision-language model as the "is it done?" judge, with LoRA.

Three steps, each a subcommand:

  prepare  labels.jsonl -> data/   decode screenshots, build yes/no training examples, split by worker
  train    data/ -> adapter/       LoRA fine-tune (needs a GPU: torch, transformers, peft)
  predict  data/ + adapter/ -> predictions.jsonl, which eval_judges.py --predictions compares
           against the live judge on the same held-out tasks

Default base model: HuggingFaceTB/SmolVLM-256M-Instruct, the one the app already runs in the
browser, so the questions below are the same ones the in-browser judge asks.

Examples built from each labeled task:
  - final screen (evidence_image) + "Is <task> finished?"        -> yes if approved, no otherwise
  - final screen + "Does the screen show: <checklist item>?"   -> no for the item the reviewer
    said failed; yes for every item of an approved task
  - opted-in frames from the first 70% of the work time + "Is <task> finished?" -> no
    (work in progress; the frames near the end are skipped because their label is ambiguous)

Status: `prepare` and `train --dry-run` are tested on exported data. `train` and `predict` are
written against the transformers/peft APIs but have NOT been run in this repository's CI (no GPU).
"""
from __future__ import annotations

import argparse
import base64
import json
import random
import re
import sys
from pathlib import Path

DEFAULT_MODEL = "HuggingFaceTB/SmolVLM-256M-Instruct"
DATA_URL = re.compile(r"^data:image/(jpeg|png|webp);base64,(.+)$", re.S)


def task_question(row: dict) -> str:
    done = f" It is done when: {row['done_when']}" if row.get("done_when") else ""
    return (f'The person was asked to: "{row["title"]}".{done} '
            "Does this screen show that task finished and working? Answer only yes or no.")


def item_question(item: str) -> str:
    return f'Does this screen show: "{item}"? Answer only yes or no.'


def save_image(data_url: str | None, path: Path) -> bool:
    m = DATA_URL.match(data_url or "")
    if not m:
        return False
    path.write_bytes(base64.b64decode(m.group(2)))
    return True


# ---------------------------------------------------------------- prepare
def prepare(args) -> None:
    rows = [json.loads(l) for l in open(args.labels, encoding="utf-8") if l.strip()]
    rows = [r for r in rows if not r.get("sample")]
    out = Path(args.out)
    (out / "images").mkdir(parents=True, exist_ok=True)

    workers = sorted({r.get("assignee") or "?" for r in rows})
    rnd = random.Random(args.seed)
    rnd.shuffle(workers)
    n_hold = max(1, round(len(workers) * args.holdout)) if len(workers) > 1 else 0
    held = set(workers[:n_hold])

    splits = {"train": [], "eval": []}
    skipped = 0
    for r in rows:
        split = "eval" if (r.get("assignee") or "?") in held else "train"
        done = bool(r["label"]["done"])
        examples = []
        final = out / "images" / f"{r['task_id']}-final.jpg"
        if save_image(r.get("evidence_image"), final):
            examples.append((final, task_question(r), done, "final"))
            failed = r["label"].get("failed_item")
            for i, item in enumerate(r.get("checklist") or []):
                if done:
                    examples.append((final, item_question(item), True, f"item{i}"))
                elif failed == i:
                    examples.append((final, item_question(item), False, f"item{i}"))
        frames = r.get("frames") or []
        if frames:
            end = max(f["t_ms"] for f in frames) or 1
            for k, f in enumerate(frames):
                if f["t_ms"] > 0.7 * end:
                    continue
                p = out / "images" / f"{r['task_id']}-f{k}.jpg"
                if save_image(f.get("image"), p):
                    examples.append((p, task_question(r), False, "in_progress"))
        if not examples:
            skipped += 1
        for path, q, yes, kind in examples:
            splits[split].append({"image": str(path.relative_to(out)), "prompt": q, "answer": "yes" if yes else "no",
                                  "task_id": r["task_id"], "assignee": r.get("assignee"), "kind": kind,
                                  "calibration": bool(r.get("calibration"))})

    for name, ex in splits.items():
        with open(out / f"{name}.jsonl", "w", encoding="utf-8") as f:
            for e in ex:
                f.write(json.dumps(e) + "\n")
    yes = lambda ex: sum(e["answer"] == "yes" for e in ex)
    print(f"{len(rows)} tasks -> train {len(splits['train'])} examples ({yes(splits['train'])} yes), "
          f"eval {len(splits['eval'])} examples ({yes(splits['eval'])} yes); held-out workers: {len(held)}; "
          f"tasks without a usable image: {skipped}")


def read_examples(data: Path, split: str) -> list[dict]:
    path = data / f"{split}.jsonl"
    if not path.exists():
        sys.exit(f"{path} not found: run prepare first")
    return [json.loads(l) for l in open(path, encoding="utf-8") if l.strip()]


# ------------------------------------------------------------------ train
def train(args) -> None:
    data = Path(args.data)
    examples = read_examples(data, "train")
    missing = [e["image"] for e in examples if not (data / e["image"]).exists()]
    print(f"{len(examples)} training examples, {sum(e['answer'] == 'yes' for e in examples)} yes; missing images: {len(missing)}")
    if args.dry_run:
        return
    if not examples:
        sys.exit("no training examples")

    import torch
    from peft import LoraConfig, get_peft_model
    from PIL import Image
    from transformers import AutoModelForVision2Seq, AutoProcessor

    device = "cuda" if torch.cuda.is_available() else "cpu"
    processor = AutoProcessor.from_pretrained(args.model)
    model = AutoModelForVision2Seq.from_pretrained(
        args.model, torch_dtype=torch.bfloat16 if device == "cuda" else torch.float32).to(device)
    model = get_peft_model(model, LoraConfig(
        r=args.rank, lora_alpha=args.rank * 2, lora_dropout=0.05,
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj"], task_type="CAUSAL_LM"))
    model.print_trainable_parameters()

    def batch(exs):
        texts, images, prompt_lens = [], [], []
        for e in exs:
            msgs = [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": e["prompt"]}]}]
            prompt = processor.apply_chat_template(msgs, add_generation_prompt=True)
            texts.append(prompt + " " + e["answer"].capitalize() + ".")
            images.append([Image.open(data / e["image"]).convert("RGB")])
            prompt_lens.append(len(processor(text=prompt, images=images[-1])["input_ids"][0]))
        enc = processor(text=texts, images=images, return_tensors="pt", padding=True)
        labels = enc["input_ids"].clone()
        labels[enc["attention_mask"] == 0] = -100
        for i, n in enumerate(prompt_lens):  # learn only the answer tokens
            labels[i, :n] = -100
        enc["labels"] = labels
        return {k: v.to(device) for k, v in enc.items()}

    opt = torch.optim.AdamW([p for p in model.parameters() if p.requires_grad], lr=args.lr)
    rnd = random.Random(args.seed)
    model.train()
    step = 0
    for epoch in range(args.epochs):
        rnd.shuffle(examples)
        for i in range(0, len(examples), args.batch):
            loss = model(**batch(examples[i:i + args.batch])).loss
            loss.backward()
            opt.step()
            opt.zero_grad()
            step += 1
            if step % 10 == 0:
                print(f"epoch {epoch + 1} step {step} loss {loss.item():.4f}")
    model.save_pretrained(args.output)
    processor.save_pretrained(args.output)
    print(f"saved LoRA adapter to {args.output}")


# ---------------------------------------------------------------- predict
def predict(args) -> None:
    import torch
    from peft import PeftModel
    from PIL import Image
    from transformers import AutoModelForVision2Seq, AutoProcessor

    data = Path(args.data)
    examples = [e for e in read_examples(data, args.split) if e["kind"] == "final"]
    device = "cuda" if torch.cuda.is_available() else "cpu"
    processor = AutoProcessor.from_pretrained(args.model)
    model = AutoModelForVision2Seq.from_pretrained(args.model).to(device)
    if args.adapter:
        model = PeftModel.from_pretrained(model, args.adapter).to(device)
    model.eval()
    tok = processor.tokenizer
    yes_ids = {tok.encode(w, add_special_tokens=False)[0] for w in ("Yes", " Yes", "yes", " yes")}
    no_ids = {tok.encode(w, add_special_tokens=False)[0] for w in ("No", " No", "no", " no")}

    with open(args.out, "w", encoding="utf-8") as f, torch.no_grad():
        for e in examples:
            msgs = [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": e["prompt"]}]}]
            prompt = processor.apply_chat_template(msgs, add_generation_prompt=True)
            enc = processor(text=prompt, images=[Image.open(data / e["image"]).convert("RGB")], return_tensors="pt").to(device)
            probs = model(**enc).logits[0, -1].float().softmax(-1)
            p_yes = sum(probs[i].item() for i in yes_ids)
            p_no = sum(probs[i].item() for i in no_ids)
            conf = p_yes / (p_yes + p_no) if p_yes + p_no else 0.0
            f.write(json.dumps({"task_id": e["task_id"], "judge": args.name, "accepted": conf >= 0.5,
                                "confidence": round(conf, 4)}) + "\n")
    print(f"wrote {len(examples)} predictions to {args.out}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("prepare")
    p.add_argument("labels")
    p.add_argument("out")
    p.add_argument("--holdout", type=float, default=0.2, help="share of workers held out for evaluation")
    p.add_argument("--seed", type=int, default=0)
    p.set_defaults(fn=prepare)

    t = sub.add_parser("train")
    t.add_argument("data")
    t.add_argument("--model", default=DEFAULT_MODEL)
    t.add_argument("--output", default="adapter")
    t.add_argument("--epochs", type=int, default=2)
    t.add_argument("--batch", type=int, default=4)
    t.add_argument("--lr", type=float, default=1e-4)
    t.add_argument("--rank", type=int, default=16)
    t.add_argument("--seed", type=int, default=0)
    t.add_argument("--dry-run", action="store_true", help="check the prepared data without loading a model")
    t.set_defaults(fn=train)

    q = sub.add_parser("predict")
    q.add_argument("data")
    q.add_argument("--adapter", help="LoRA adapter dir; omit to score the base model")
    q.add_argument("--model", default=DEFAULT_MODEL)
    q.add_argument("--split", default="eval")
    q.add_argument("--name", default="lora")
    q.add_argument("--out", default="predictions.jsonl")
    q.set_defaults(fn=predict)

    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
