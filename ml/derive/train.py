#!/usr/bin/env python3
"""Train the task deriver (model.py) on labeled sessions and save its weights as JSON.

  python3 ml/derive/train.py data/synth.jsonl [data/devmode.jsonl data/coding.jsonl …] --out weights.json

Input: the dataset format in README.md (one session per line: lines, source, tasks with the line numbers they
cover, a label tier and a split). Rows with split "test" are never trained on. Label tiers can be weighted:
human corrections ("gold") count most, synthetic and weak labels least, model answers ("silver") in between.

Linking is trained with teacher forcing: each labeled line, in time order, is paired with every task that was
already open at that point (its true task is the positive; if its task had not started yet, every pair is a
negative, which teaches "start a new task"). Thresholds are tuned on the dev split.

Needs: pip install numpy scikit-learn  (inference in model.py needs neither)
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import warnings

from sklearn.feature_extraction import DictVectorizer
from sklearn.linear_model import LogisticRegression, Ridge

sys.path.insert(0, __file__.rsplit('/', 1)[0])
from model import Cluster, Deriver, candidates, link_features, noise_features, parse, task_features  # noqa: E402

warnings.filterwarnings('ignore', category=FutureWarning)

TIER_WEIGHT = {'gold': 3.0, 'silver': 1.0, 'weak': 0.7, 'synthetic': 0.7}


def load(paths: list[str]) -> list[dict]:
    rows = []
    for p in paths:
        with open(p) as f:
            rows += [json.loads(l) for l in f if l.strip()]
    return rows


def assignment(ex: dict) -> dict:
    a = {}
    for ti, t in enumerate(ex['tasks']):
        for i in t['lines']:
            a.setdefault(i, ti)
    return a


def examples(rows: list[dict]):
    noise_X, noise_y, noise_w = [], [], []
    link_X, link_y, link_w = [], [], []
    task_X, done_y, est_y, task_w, est_w = [], [], [], [], []
    for ex in rows:
        w = TIER_WEIGHT.get(ex.get('label', 'silver'), 1.0)
        L = parse(ex['lines'])
        gold = assignment(ex)
        source = ex.get('source', 'browser')
        for j, x in enumerate(L):
            if x.kind == 'header':
                continue
            noise_X.append(noise_features(L, j))
            noise_y.append(int(j not in gold))
            noise_w.append(w)
        clusters, owner = [], []  # owner[k] = gold task index of cluster k
        for j, x in enumerate(L):
            if j not in gold or x.kind == 'header':
                continue
            t = gold[j]
            for k, r in candidates(clusters, x):
                link_X.append(link_features(x, clusters[k], r, source))
                link_y.append(int(owner[k] == t))
                link_w.append(w)
            if t in owner:
                clusters[owner.index(t)].add(x)
            else:
                c = Cluster()
                c.add(x)
                clusters.append(c)
                owner.append(t)
        for k, c in enumerate(clusters):
            t = ex['tasks'][owner[k]]
            if t.get('kind', 'task') != 'task':
                continue
            task_X.append(task_features(c, L))
            done_y.append(int(bool(t.get('completed'))))
            task_w.append(w)
            est = t.get('estimate_min')
            est_y.append(math.log1p(est) if est else None)
            est_w.append(w if est else 0.0)
    return (noise_X, noise_y, noise_w), (link_X, link_y, link_w), (task_X, done_y, est_y, task_w, est_w)


def fit_logistic(X, y, w, C=1.0):
    if len(set(y)) < 2:
        return {'bias': 0.0}
    v = DictVectorizer(sparse=False)
    A = v.fit_transform(X)
    m = LogisticRegression(C=C, max_iter=2000, class_weight='balanced')
    m.fit(A, y, sample_weight=w)
    coef = dict(zip(v.feature_names_, m.coef_[0].tolist()))
    coef['bias'] = coef.get('bias', 0.0) + float(m.intercept_[0])
    return coef


def fit_ridge(X, y, w, alpha=1.0):
    keep = [i for i, t in enumerate(y) if t is not None]
    if len(keep) < 5:
        return {'bias': math.log1p(15)}
    v = DictVectorizer(sparse=False)
    A = v.fit_transform([X[i] for i in keep])
    m = Ridge(alpha=alpha)
    m.fit(A, [y[i] for i in keep], sample_weight=[w[i] for i in keep])
    coef = dict(zip(v.feature_names_, m.coef_.tolist()))
    coef['bias'] = coef.get('bias', 0.0) + float(m.intercept_)
    return coef


def tune(model: Deriver, dev: list[dict]) -> dict:
    """Pick the link threshold that maximizes pairwise F1 on the dev split."""
    from evaluate import score  # noqa: E402
    if not dev:
        return {'noise': 0.5, 'link': 0.5}
    best = (-1, 0.5, 0.5)
    for nt in [0.5, 0.6, 0.7, 0.8]:
        for th in [0.3, 0.4, 0.5, 0.6, 0.7]:
            model.w['thresholds'] = {'noise': nt, 'link': th}
            s = score(dev, lambda ex: model.derive(ex['lines'], ex.get('source', 'browser')))
            if s['pair_f1'] + s['task_f1'] > best[0]:
                best = (s['pair_f1'] + s['task_f1'], nt, th)
    return {'noise': best[1], 'link': best[2]}


def train(rows: list[dict], C: float = 1.0) -> Deriver:
    train_rows = [r for r in rows if r.get('split', 'train') == 'train']
    dev_rows = [r for r in rows if r.get('split') == 'dev']
    (nX, ny, nw), (lX, ly, lw), (tX, dy, ey, tw, ew) = examples(train_rows)
    w = {
        'noise': fit_logistic(nX, ny, nw, C),
        'link': fit_logistic(lX, ly, lw, C),
        'complete': fit_logistic(tX, dy, tw, C),
        'estimate': fit_ridge(tX, ey, ew),
        'trained_on': {'sessions': len(train_rows), 'lines': len(nX), 'link_pairs': len(lX), 'tasks': len(tX)},
    }
    model = Deriver(w)
    model.w['thresholds'] = tune(model, dev_rows)
    return model


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('data', nargs='+')
    ap.add_argument('--out', default='derive-weights.json')
    ap.add_argument('--C', type=float, default=1.0, help='inverse regularization strength')
    a = ap.parse_args(argv)
    rows = load(a.data)
    model = train(rows, a.C)
    with open(a.out, 'w') as f:
        json.dump(model.w, f, indent=1)
    print(f'trained on {model.w["trained_on"]}; thresholds {model.w["thresholds"]} → {a.out}', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
