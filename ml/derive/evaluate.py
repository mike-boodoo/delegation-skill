#!/usr/bin/env python3
"""Score task derivers against labeled sessions.

  python3 ml/derive/evaluate.py data.jsonl --weights derive-weights.json [--predictions a.jsonl b.jsonl] [--split test]

Compares, on the same sessions:
  heuristic     the unsupervised decoder in model.py (hand-set weights, no labels)
  trained       a model trained by train.py (--weights)
  <file>        any other deriver's output (--predictions): one { "id", "tasks": [{ lines, title, completed,
                estimate_min }] } per line, e.g. the repository's own local fallback (repo_baseline.mjs) or the
                live Claude prompt's answers, so the model the site uses today is measured the same way

Metrics:
  pair P/R/F1   over pairs of lines: are two lines in the same task? Handles interleaved tasks and is the main
                segmentation score (lines in no task are never "together")
  noise acc     lines correctly left out of every task (or correctly kept)
  task P/R/F1   a derived task matches a labeled one when their lines overlap by Jaccard >= 0.5
  done acc      on matched tasks, "completed" agrees with the label
  est MAE, ≤2×  on matched tasks with an estimate: mean absolute error in minutes, share within a factor of two
  title F1      on matched tasks, word overlap of the titles (a rough proxy; read samples with --show)
Breakdowns by source (browser / coding) and by label tier.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict

sys.path.insert(0, __file__.rsplit('/', 1)[0])
from model import Deriver, heuristic  # noqa: E402


def words(s: str) -> list[str]:
    return re.findall(r'[a-z0-9]+', str(s or '').lower())


def token_f1(a: str, b: str) -> float:
    x, y = words(a), words(b)
    if not x or not y:
        return 0.0
    common = sum(min(x.count(w), y.count(w)) for w in set(x))
    if not common:
        return 0.0
    p, r = common / len(x), common / len(y)
    return 2 * p * r / (p + r)


def body_lines(ex: dict) -> list[int]:
    return [i for i, l in enumerate(ex['lines']) if not re.match(r'^\[\+\d+\] Session of ', l)]


def owner_map(tasks: list[dict]) -> dict:
    m = {}
    for k, t in enumerate(tasks):
        for i in t.get('lines', []):
            m.setdefault(i, k)
    return m


def compare(ex: dict, pred: list[dict]) -> dict:
    idx = body_lines(ex)
    g, p = owner_map(ex['tasks']), owner_map(pred)
    tp = fp = fn = 0
    for a in range(len(idx)):
        for b in range(a + 1, len(idx)):
            i, j = idx[a], idx[b]
            gs = i in g and j in g and g[i] == g[j]
            ps = i in p and j in p and p[i] == p[j]
            tp += gs and ps
            fp += ps and not gs
            fn += gs and not ps
    noise_ok = sum((i in g) == (i in p) for i in idx)
    # Task matching by line overlap.
    gold_sets = [set(t['lines']) for t in ex['tasks']]
    used, matches = set(), []
    for k, t in enumerate(pred):
        s = set(t.get('lines', []))
        best, bj = None, 0.5
        for gi, gset in enumerate(gold_sets):
            if gi in used or not s or not gset:
                continue
            j = len(s & gset) / len(s | gset)
            if j >= bj:
                best, bj = gi, j
        if best is not None:
            used.add(best)
            matches.append((ex['tasks'][best], t))
    return dict(tp=tp, fp=fp, fn=fn, noise_ok=noise_ok, n_lines=len(idx), n_gold=len(gold_sets), n_pred=len(pred), matches=matches)


def summarize(results: list[dict]) -> dict:
    tp, fp, fn = (sum(r[k] for r in results) for k in ('tp', 'fp', 'fn'))
    prec = tp / (tp + fp) if tp + fp else 0.0
    rec = tp / (tp + fn) if tp + fn else 0.0
    ms = [m for r in results for m in r['matches']]
    ng, npred = sum(r['n_gold'] for r in results), sum(r['n_pred'] for r in results)
    tprec, trec = (len(ms) / npred if npred else 0.0), (len(ms) / ng if ng else 0.0)
    done = [bool(g.get('completed')) == bool(p.get('completed')) for g, p in ms]
    est = [(g['estimate_min'], p['estimate_min']) for g, p in ms if g.get('estimate_min') and p.get('estimate_min')]
    return {
        'sessions': len(results),
        'pair_p': prec, 'pair_r': rec, 'pair_f1': 2 * prec * rec / (prec + rec) if prec + rec else 0.0,
        'noise_acc': sum(r['noise_ok'] for r in results) / max(1, sum(r['n_lines'] for r in results)),
        'task_p': tprec, 'task_r': trec, 'task_f1': 2 * tprec * trec / (tprec + trec) if tprec + trec else 0.0,
        'done_acc': sum(done) / len(done) if done else None,
        'est_mae': sum(abs(a - b) for a, b in est) / len(est) if est else None,
        'est_2x': sum(1 for a, b in est if 0.5 <= b / a <= 2) / len(est) if est else None,
        'title_f1': sum(token_f1(g['title'], p.get('title', '')) for g, p in ms) / len(ms) if ms else None,
    }


def score(rows: list[dict], derive) -> dict:
    return summarize([compare(ex, derive(ex)) for ex in rows])


def fmt(v) -> str:
    return '   —' if v is None else f'{v:5.2f}' if isinstance(v, float) and v <= 1.0001 else f'{v:5.1f}'


COLS = ['pair_f1', 'pair_p', 'pair_r', 'noise_acc', 'task_f1', 'done_acc', 'est_mae', 'est_2x', 'title_f1']


def table(name_rows: list[tuple[str, dict]]) -> str:
    head = f'{"":22}{"sess":>5} ' + ' '.join(f'{c:>9}' for c in COLS)
    out = [head]
    for name, s in name_rows:
        out.append(f'{name:22}{s["sessions"]:5d} ' + ' '.join(f'{fmt(s[c]):>9}' for c in COLS))
    return '\n'.join(out)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('data', nargs='+')
    ap.add_argument('--weights', help='trained weights from train.py')
    ap.add_argument('--predictions', nargs='*', default=[], help='other derivers\' outputs, by session id')
    ap.add_argument('--split', default='test', help='which split to score ("all" for every row)')
    ap.add_argument('--show', type=int, default=0, help='print this many sessions with gold and predicted tasks')
    a = ap.parse_args(argv)
    rows = [json.loads(l) for p in a.data for l in open(p) if l.strip()]
    if a.split != 'all':
        rows = [r for r in rows if r.get('split', 'test') == a.split]
    if not rows:
        print('no rows in that split', file=sys.stderr)
        return 1
    derivers = {'heuristic (no labels)': lambda ex, m=heuristic(): m.derive(ex['lines'], ex.get('source', 'browser'))}
    if a.weights:
        m = Deriver.load(a.weights)
        derivers['trained'] = lambda ex, m=m: m.derive(ex['lines'], ex.get('source', 'browser'))
    for path in a.predictions:
        by_id = {}
        for l in open(path):
            if l.strip():
                o = json.loads(l)
                by_id[o['id']] = o['tasks']
        derivers[path.rsplit('/', 1)[-1].removesuffix('.jsonl')] = lambda ex, b=by_id: b.get(ex['id'], [])
    groups = defaultdict(list)
    for r in rows:
        groups['all'].append(r)
        groups[r.get('source', 'browser')].append(r)
        groups[f'tier:{r.get("label", "?")}'].append(r)
    for gname, grows in groups.items():
        if gname.startswith('tier:') and len({r.get('label') for r in rows}) < 2:
            continue
        print(f'\n== {gname} ({len(grows)} sessions)')
        print(table([(n, score(grows, d)) for n, d in derivers.items()]))
    for ex in rows[:a.show]:
        print(f'\n--- {ex["id"]} ({ex.get("source")})')
        for i, l in enumerate(ex['lines']):
            print(f'  L{i} {l}')
        print('  gold:   ' + ' | '.join(f'{t["title"]} {"✓" if t.get("completed") else "·"} {t["lines"]}' for t in ex['tasks']))
        for n, d in derivers.items():
            print(f'  {n[:8]:8}' + ' | '.join(f'{t["title"]} {"✓" if t.get("completed") else "·"} {t["lines"]}' for t in d(ex)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
