#!/usr/bin/env python3
"""Turn recordings into labeled sessions for train.py and evaluate.py, and labeled sessions into fine-tuning data.

  convert.py weak    timelines.jsonl            > weak.jsonl     coding timelines (connector `export`) labeled by rule
  convert.py devmode dev-sessions.jsonl         > devmode.jsonl  dev mode's "Export for training" (the model's tasks)
  convert.py teacher timelines.jsonl preds.jsonl > silver.jsonl  timelines + a teacher's answers (teacher.mjs)
  convert.py sft     labeled.jsonl [...]        > sft.jsonl      prompt/completion pairs to fine-tune a generative deriver

Label tiers, from strongest: gold (a person corrected or confirmed it: set "corrected": true on a dev-mode
session, or "label": "gold" by hand), silver (a strong model's answer), weak (rules over signals the log already
has), synthetic (synth.py). Splits are assigned by a hash of the session id (80/10/10) unless a row has one.

Weak labels for coding work come from what the log already says about where one change ends and the next begins:
a request ("Asked") of a few words or more starts a task unless nothing has been done since the last one; a
commit, push or pull request closes it and names it; short replies ("yes", "thanks", "go ahead") continue the
task they answer. These labels are noisy, but there are a lot of them, and commit messages are titles a person wrote.
"""
from __future__ import annotations

import hashlib
import json
import re
import sys

sys.path.insert(0, __file__.rsplit('/', 1)[0])
from model import parse, past  # noqa: E402

ACK = re.compile(r'^(yes|yep|ok(ay)?|sure|thanks?( you)?|ty|go( ahead)?|do it|continue|proceed|looks good|lgtm|great|perfect|'
                 r'install it here|skip it|not now|no)\b[.! ]*$', re.I)


def split_of(row_id: str) -> str:
    h = int(hashlib.sha1(row_id.encode()).hexdigest()[:8], 16) % 10
    return 'test' if h == 0 else 'dev' if h == 1 else 'train'


def read(path: str) -> list[dict]:
    text = open(path).read().strip()
    if text.startswith('['):
        return json.loads(text)
    return [json.loads(l) for l in text.splitlines() if l.strip()]


def emit(rows):
    for r in rows:
        r.setdefault('split', split_of(str(r['id'])))
        sys.stdout.write(json.dumps(r) + '\n')


# ------------------------------------------------------------------ weak labels for coding timelines
def weak_label(row: dict) -> dict:
    L = parse(row['lines'])
    tasks, cur = [], None

    def close():
        nonlocal cur
        if cur and any(L[i].agent for i in cur['lines']):
            ls = [L[i] for i in cur['lines']]
            checks = [y for y in ls if y.kind == 'ran' and y.check]
            committed = next((re.match(r'^(?:\[Agent\] )?Committed "(.+?)"', y.text) for y in reversed(ls) if y.kind == 'committed'), None)
            finished = any(y.kind in ('committed', 'pushed', 'pr') for y in ls) or (checks and checks[-1].outcome == 'ok')
            edits = any(y.kind in ('edited', 'wrote') for y in ls)
            title = past(committed.group(1)) if committed else past(cur['ask']) if cur['ask'] else 'Worked on the code'
            tasks.append(dict(title=title[:200], kind='task', completed=bool(finished and (edits or committed)),
                              estimate_min=None, method='ai', lines=cur['lines'],
                              from_min=ls[0].minute, to_min=ls[-1].minute))
        cur = None

    for x in L:
        if x.kind == 'header':
            continue
        if x.kind == 'asked':
            m = re.match(r'^Asked:? "(.*)"', x.text)
            ask = (m.group(1) if m else '').rstrip('…')
            if ACK.match(ask) and cur:
                cur['lines'].append(x.i)
                continue
            if cur and any(L[i].agent for i in cur['lines']):
                close()
            if cur:  # a request with nothing done yet: the new one refines it
                cur['lines'].append(x.i)
                cur['ask'] = cur['ask'] or ask
                continue
            cur = {'ask': ask, 'lines': [x.i]}
            continue
        if cur is None:
            cur = {'ask': '', 'lines': []}
        cur['lines'].append(x.i)
        if x.kind in ('committed', 'pushed', 'pr'):
            nxt = L[x.i + 1] if x.i + 1 < len(L) else None
            if not (nxt and nxt.kind in ('pushed', 'pr', 'committed')):
                close()
    close()
    return {**row, 'tasks': tasks, 'label': 'weak'}


# ------------------------------------------------------------------ dev mode sessions
def from_devmode(s: dict) -> dict | None:
    tasks = [dict(title=t.get('title', ''), kind=t.get('kind', 'task'), completed=bool(t.get('completed')),
                  estimate_min=t.get('estimate_min'), method=t.get('method', 'manual'), lines=t.get('lines') or [],
                  category=t.get('category')) for t in s.get('tasks', [])]
    tasks = [t for t in tasks if t['lines']]
    if not s.get('lines'):
        return None
    tier = 'gold' if s.get('corrected') else 'local' if s.get('derived_by') == 'local' else 'silver'
    return dict(id=s.get('id'), source='browser', minutes=max(1, round((s.get('last', 0) - s.get('start', 0)) / 60000)),
                lines=s['lines'], tasks=tasks, label=tier, derived_by=s.get('derived_by'))


# ------------------------------------------------------------------ fine-tuning pairs
SFT_SYSTEM = ('Split this recorded timeline into the tasks it shows. Answer JSON: {"tasks": [{"title", "lines", '
              '"completed", "estimate_min", "kind"}]}. Lines not in any task are left out.')


def sft(row: dict) -> dict:
    timeline = '\n'.join(f'L{i} {l}' for i, l in enumerate(row['lines']))
    answer = {'tasks': [{k: t.get(k) for k in ('title', 'lines', 'completed', 'estimate_min', 'kind')} for t in row['tasks']]}
    return {'id': row['id'], 'label': row.get('label'), 'split': row.get('split'),
            'messages': [{'role': 'system', 'content': SFT_SYSTEM},
                         {'role': 'user', 'content': f'Source: {row.get("source", "browser")}\n\n{timeline}'},
                         {'role': 'assistant', 'content': json.dumps(answer)}]}


def main(argv=None) -> int:
    argv = argv if argv is not None else sys.argv[1:]
    if not argv or argv[0] not in ('weak', 'devmode', 'teacher', 'sft'):
        print(__doc__, file=sys.stderr)
        return 2
    cmd, paths = argv[0], argv[1:]
    if cmd == 'weak':
        emit(weak_label(r) for p in paths for r in read(p))
    elif cmd == 'devmode':
        rows = [from_devmode(s) for p in paths for s in read(p)]
        emit(r for r in rows if r and r['label'] != 'local')  # the local fallback's answers would only teach itself
    elif cmd == 'teacher':
        timelines = {r['id']: r for r in read(paths[0])}
        for p in read(paths[1]):
            if p['id'] in timelines:
                emit([{**timelines[p['id']], 'tasks': p['tasks'], 'label': 'silver', 'derived_by': p.get('model')}])
    else:
        for p in paths:
            for r in read(p):
                r.setdefault('split', split_of(str(r['id'])))
                sys.stdout.write(json.dumps(sft(r)) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main())
