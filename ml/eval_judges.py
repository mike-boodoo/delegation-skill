#!/usr/bin/env python3
"""Evaluate screen-reading judges against human labels.

Input: the JSONL the app exports from Board -> "Export labeled data" (one reviewed task per
line). Ground truth is `label.done`: the delegator approved it and it was not a calibration fake.

What it reports, for the app's live judge and for any candidate judges you re-ran offline
(`--predictions`, e.g. from train_lora.py predict):

  accuracy, precision, recall
  false-accept rate   judge said done, human said not done  (the costly error: unearned "done")
  fake-catch rate     calibration tasks the judge did NOT accept
  per category / per held-out worker breakdowns, so a judge that only learned one person's
  screens or one kind of work shows up
  a confidence threshold that keeps the false-accept rate under --max-false-accept
  checklist misses    rejections where the judge had marked the failed item as met

Standard library only. Self-test without data:  python3 ml/eval_judges.py --synthetic 300
"""
from __future__ import annotations

import argparse
import json
import random
import sys
from collections import defaultdict


# ------------------------------------------------------------------ data
def load_rows(path: str) -> list[dict]:
    rows = []
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError as e:
                sys.exit(f"{path}:{n}: not JSON ({e})")
    return rows


def load_predictions(paths: list[str]) -> dict[str, dict[str, dict]]:
    """{judge_name: {task_id: {"accepted": bool, "confidence": float|None}}}"""
    out: dict[str, dict[str, dict]] = defaultdict(dict)
    for path in paths:
        for p in load_rows(path):
            out[p.get("judge", path)][p["task_id"]] = p
    return out


def category(row: dict) -> str:
    return row.get("category") or row.get("project") or "uncategorized"


# ---------------------------------------------------------------- metrics
def confusion(pairs: list[tuple[bool, bool]]) -> dict:
    tp = sum(1 for p, y in pairs if p and y)
    fp = sum(1 for p, y in pairs if p and not y)
    fn = sum(1 for p, y in pairs if not p and y)
    tn = sum(1 for p, y in pairs if not p and not y)
    n = len(pairs)
    div = lambda a, b: round(a / b, 3) if b else None
    return {
        "n": n,
        "accuracy": div(tp + tn, n),
        "precision": div(tp, tp + fp),
        "recall": div(tp, tp + fn),
        "false_accept_rate": div(fp, fp + tn),  # of tasks that were NOT done, share the judge passed
        "tp": tp, "fp": fp, "fn": fn, "tn": tn,
    }


def evaluate(rows: list[dict], predict, max_false_accept: float) -> dict:
    scored = [(predict(r), r) for r in rows]
    scored = [(p, r) for p, r in scored if p is not None]
    pairs = [(p["accepted"], bool(r["label"]["done"])) for p, r in scored]
    report = {"overall": confusion(pairs)}

    calib = [(p, r) for p, r in scored if r.get("calibration")]
    report["fake_catch_rate"] = (
        round(sum(1 for p, _ in calib if not p["accepted"]) / len(calib), 3) if calib else None
    )
    report["calibration_n"] = len(calib)

    for key, fn in (("by_category", category), ("by_worker", lambda r: r.get("assignee") or "?")):
        groups = defaultdict(list)
        for p, r in scored:
            groups[fn(r)].append((p["accepted"], bool(r["label"]["done"])))
        report[key] = {k: confusion(v) for k, v in sorted(groups.items())}

    # Leave-one-worker-out: does a threshold tuned on everyone else hold for an unseen worker?
    report["held_out_workers"] = held_out(scored, max_false_accept)
    report["threshold"] = pick_threshold(scored, max_false_accept)
    report["checklist_misses"] = checklist_misses(scored)
    return report


def sweep(scored, t):
    return [((p["accepted"] and (p.get("confidence") or 0) >= t), bool(r["label"]["done"])) for p, r in scored]


def pick_threshold(scored, max_fa: float) -> dict | None:
    """Lowest confidence threshold whose false-accept rate is within budget (keeps most recall)."""
    with_conf = [(p, r) for p, r in scored if p.get("confidence") is not None]
    if not with_conf:
        return None
    for t in [round(x * 0.05, 2) for x in range(0, 21)]:
        c = confusion(sweep(with_conf, t))
        if c["false_accept_rate"] is None or c["false_accept_rate"] <= max_fa:
            return {"confidence_at_least": t, **c}
    return {"confidence_at_least": None, "note": f"no threshold reaches false-accept <= {max_fa}"}


def held_out(scored, max_fa: float) -> dict:
    workers = sorted({r.get("assignee") or "?" for _, r in scored})
    if len(workers) < 2:
        return {}
    out = {}
    for w in workers:
        train = [(p, r) for p, r in scored if (r.get("assignee") or "?") != w]
        test = [(p, r) for p, r in scored if (r.get("assignee") or "?") == w]
        th = pick_threshold(train, max_fa)
        t = th and th.get("confidence_at_least")
        if t is None:
            continue
        c = confusion(sweep([(p, r) for p, r in test if p.get("confidence") is not None], t))
        out[w] = {"threshold_from_others": t, **c}
    return out


def checklist_misses(scored) -> dict:
    """Rejections naming a failed item that the judge had marked as met."""
    named = missed = 0
    for p, r in scored:
        item = r["label"].get("failed_item")
        if r["label"].get("review") != "rejected" or item is None:
            continue
        judged = (p.get("checklist") or r["judge"].get("checklist") or [])
        if item < len(judged):
            named += 1
            missed += bool(judged[item].get("met"))
    return {"rejections_with_item": named, "judge_marked_failed_item_met": missed}


# -------------------------------------------------------------- synthetic
def synthetic(n: int, seed: int = 1) -> list[dict]:
    """Fake rows with a known judge quality, to check the script end to end."""
    rnd = random.Random(seed)
    cats = ["coding", "writing", "design", "finance"]
    rows = []
    for i in range(n):
        calibration = rnd.random() < 1 / 3  # the memo's protocol: a third of tasks are faked
        really_done = (not calibration) and rnd.random() < 0.8
        # A judge that is right ~85% of the time, more confident when right.
        right = rnd.random() < 0.85
        accepted = really_done if right else not really_done
        conf = rnd.uniform(0.75, 0.98) if right else rnd.uniform(0.5, 0.8)
        items = 3
        failed = None if really_done else rnd.randrange(items)
        rows.append({
            "task_id": f"syn-{i}",
            "title": f"Synthetic task {i}",
            "category": rnd.choice(cats),
            "assignee": f"worker-{rnd.randrange(6)}",
            "calibration": calibration,
            "checklist": [f"item {k}" for k in range(items)],
            "label": {"done": really_done, "review": "approved" if really_done else "rejected",
                      "failed_item": None if calibration else failed},
            "judge": {"accepted": accepted, "confidence": round(conf, 2) if accepted else None,
                      "checklist": [{"met": accepted or k != failed} for k in range(items)]},
        })
    return rows


# ------------------------------------------------------------------- main
def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("labels", nargs="?", help="JSONL exported from the app")
    ap.add_argument("--predictions", nargs="*", default=[], help="JSONL of {task_id, judge, accepted, confidence}")
    ap.add_argument("--max-false-accept", type=float, default=0.05)
    ap.add_argument("--include-sample", action="store_true", help="keep rows marked sample (demo data)")
    ap.add_argument("--synthetic", type=int, help="generate N synthetic rows instead of reading a file")
    ap.add_argument("--json", action="store_true", help="print the full report as JSON")
    args = ap.parse_args()

    if args.synthetic:
        rows = synthetic(args.synthetic)
    elif args.labels:
        rows = load_rows(args.labels)
    else:
        ap.error("give a labels file or --synthetic N")
    if not args.include_sample:
        rows = [r for r in rows if not r.get("sample")]
    if not rows:
        sys.exit("no rows to evaluate (demo sample rows are skipped unless --include-sample)")

    judges = {"live": lambda r: {"accepted": bool(r["judge"]["accepted"]), "confidence": r["judge"].get("confidence"),
                                 "checklist": r["judge"].get("checklist")}}
    for name, preds in load_predictions(args.predictions).items():
        judges[name] = lambda r, preds=preds: preds.get(r["task_id"])

    reports = {name: evaluate(rows, fn, args.max_false_accept) for name, fn in judges.items()}
    if args.json:
        print(json.dumps(reports, indent=2))
        return

    done = sum(1 for r in rows if r["label"]["done"])
    print(f"{len(rows)} labeled tasks: {done} done, {len(rows) - done} not done "
          f"({sum(1 for r in rows if r.get('calibration'))} calibration fakes)\n")
    print(f"{'judge':<16}{'n':>5}{'acc':>7}{'prec':>7}{'recall':>8}{'false-acc':>11}{'fakes caught':>14}")
    for name, rep in reports.items():
        o = rep["overall"]
        f = lambda x: "—" if x is None else f"{x:.2f}"
        print(f"{name:<16}{o['n']:>5}{f(o['accuracy']):>7}{f(o['precision']):>7}{f(o['recall']):>8}"
              f"{f(o['false_accept_rate']):>11}{f(rep['fake_catch_rate']):>14}")
    for name, rep in reports.items():
        th = rep["threshold"]
        if th and th.get("confidence_at_least") is not None:
            print(f"\n[{name}] accept only at confidence >= {th['confidence_at_least']}: "
                  f"false-accept {th['false_accept_rate']}, recall {th['recall']}")
        cm = rep["checklist_misses"]
        if cm["rejections_with_item"]:
            print(f"[{name}] marked the failed checklist item as met in "
                  f"{cm['judge_marked_failed_item_met']} of {cm['rejections_with_item']} rejections")
        weak = {k: v for k, v in rep["by_category"].items() if v["n"] >= 5 and (v["accuracy"] or 1) < rep["overall"]["accuracy"] - 0.1}
        if weak:
            print(f"[{name}] weaker categories: " + ", ".join(f"{k} ({v['accuracy']})" for k, v in weak.items()))


if __name__ == "__main__":
    main()
