#!/usr/bin/env python3
"""Task derivation as a learnable model: lines in, tasks out.

Deriving tasks from a timeline is split into decisions small enough to learn from a few hundred labeled
sessions and to run anywhere (the weights are a JSON file of linear coefficients, so the extension or the
connector can run them in JavaScript without a server or a GPU):

  1. noise       is this line part of any task?                       (per line, logistic regression)
  2. linking     which open task does this line continue, or is it    (per line × open task, logistic
                 the start of a new one? Tasks can interleave (tab      regression; decoded greedily in
                 switching), so this is clustering, not cutting.        time order)
  3. completed   did the task reach its result?                       (per task, logistic regression)
  4. estimate    minutes a skilled person would need                  (per task, ridge on log minutes)
  5. title       what the task was                                    (extractive here; a generative model
                                                                        fine-tuned on these labels is the
                                                                        upgrade, see distill.py)

The same features also drive an unsupervised decoder (`heuristic_link`), with hand-set weights and no
labels, which is the baseline a learned model has to beat.
"""
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field

# ------------------------------------------------------------------ reading a line
LINE = re.compile(r'^(?:L\d+ )?\[\+(\d+)\]\s*(.*)$')
QUOTED = re.compile(r'"((?:[^"\\]|\\.)*)"')
STOP = set('the a an to of in on for and or with from by at is it this that be as are was your you our we i my me '
           'please can could would should will just about into out up all new now'.split())
KINDS = ['header', 'asked', 'opened', 'back', 'clicked', 'checked', 'selected', 'typed', 'submitted', 'result',
         'edited', 'wrote', 'ran', 'committed', 'pushed', 'pr', 'read', 'planned', 'scrolled', 'pressed', 'other']
FINISH_WORDS = re.compile(r'\b(send|sent|save|saved|post|posted|pay|paid|confirm|confirmed|submit|submitted|book|booked|'
                          r'apply|applied|publish|published|share|add to cart|order|done|complete|merge|merged)\b', re.I)


@dataclass
class Line:
    i: int
    minute: int
    text: str
    agent: bool
    kind: str
    host: str = ''
    tokens: set = field(default_factory=set)
    files: set = field(default_factory=set)
    added: int = 0
    removed: int = 0
    outcome: str = ''  # 'ok' | 'failed' | ''
    check: bool = False  # a test, build, lint or type check


def kind_of(t: str) -> str:
    t = re.sub(r'^\[(Agent|AI)\] ', '', t)
    for pat, k in [(r'^Session of ', 'header'), (r'^Asked', 'asked'), (r'^Opened "', 'opened'), (r'^Back to "', 'back'),
                   (r'^Clicked ', 'clicked'), (r'^(Checked|Unchecked) ', 'checked'), (r'^Selected ', 'selected'),
                   (r'^Typed ', 'typed'), (r'^Submitted ', 'submitted'), (r'^Result:', 'result'),
                   (r'^Edited ', 'edited'), (r'^Wrote ', 'wrote'), (r'^Ran `', 'ran'), (r'^Committed ', 'committed'),
                   (r'^Pushed', 'pushed'), (r'^Opened pull request', 'pr'), (r'^(Read|Searched)', 'read'),
                   (r'^Planned', 'planned'), (r'^Scrolled', 'scrolled'), (r'^Pressed', 'pressed')]:
        if re.match(pat, t):
            return k
    return 'other'


def words(s: str) -> set:
    return {w for w in re.findall(r'[a-z][a-z0-9]+', s.lower()) if w not in STOP and len(w) > 2}


def parse(lines: list[str]) -> list[Line]:
    """Recorder lines -> Line objects. Host follows the recorder's own rule (sites.js hostsOf): the site of the
    last page each actor opened. In a coding log the 'host' is the source folder the line touches."""
    out, cur = [], {False: '', True: ''}
    for i, raw in enumerate(lines):
        m = LINE.match(raw)
        minute, text = (int(m.group(1)), m.group(2)) if m else (out[-1].minute if out else 0, raw)
        agent = bool(re.match(r'^\[(Agent|AI)\] ', text))
        body = re.sub(r'^\[(Agent|AI)\] ', '', text)
        k = kind_of(text)
        ln = Line(i=i, minute=minute, text=text, agent=agent, kind=k)
        o = re.match(r'^(?:Opened|Back to) ".*?" (\S+)', body)
        if o and k in ('opened', 'back'):
            cur[agent] = o.group(1).split('/')[0]
        ln.host = cur[agent]
        q = ' '.join(QUOTED.findall(body))
        ln.files = set(re.findall(r'[\w./-]+\.\w{1,5}\b', body)) if k in ('edited', 'wrote', 'read', 'ran') else set()
        if ln.files:
            dirs = {f.rsplit('/', 1)[0] for f in ln.files if '/' in f}
            ln.host = sorted(dirs)[0] if dirs else ln.host
        ln.tokens = words(q if q else body) | {w for f in ln.files for w in words(f.replace('/', ' ').replace('_', ' '))}
        a = re.search(r'\(\+(\d+) −(\d+)\)', body)
        if a:
            ln.added, ln.removed = int(a.group(1)), int(a.group(2))
        w = re.search(r'\((\d+) lines\)', body)
        if w and k == 'wrote':
            ln.added = int(w.group(1))
        if k == 'ran':
            ln.outcome = 'failed' if '→ failed' in body else 'ok' if '→ ok' in body else ''
            ln.check = bool(re.search(r'\b(test|pytest|jest|vitest|tsc|lint|build|cargo|go test|make)\b', body))
        out.append(ln)
    return out


def jaccard(a: set, b: set) -> float:
    return len(a & b) / len(a | b) if a and b else 0.0


# ------------------------------------------------------------------ 1. noise
def noise_features(L: list[Line], j: int) -> dict:
    x = L[j]
    f = {f'k_{x.kind}': 1.0, 'agent': float(x.agent), 'bias': 1.0}
    same_host = sum(1 for y in L if y.host and y.host == x.host)
    f['host_share'] = same_host / len(L)
    f['host_single'] = float(same_host <= 1)
    near = [y for y in L[max(0, j - 4):j] + L[j + 1:j + 5]]
    f['near_overlap'] = max((jaccard(x.tokens, y.tokens) for y in near), default=0.0)
    f['near_same_host'] = sum(1 for y in near if y.host == x.host and x.host) / max(1, len(near))
    f['host_change_both'] = float(0 < j < len(L) - 1 and L[j - 1].host != x.host and L[j + 1].host != x.host)
    f['ntok'] = min(len(x.tokens), 12) / 12
    f['generic'] = float(bool(re.search(r'Scrolled|Pressed Escape|New Tab|newtab|Notifications|git status|`ls`|\bthanks\b', x.text)))
    f['short_ask'] = float(x.kind == 'asked' and len(x.text.split()) < 6)
    return f


# ------------------------------------------------------------------ 2. linking
@dataclass
class Cluster:
    lines: list = field(default_factory=list)  # Line objects
    hosts: set = field(default_factory=set)
    tokens: set = field(default_factory=set)
    files: set = field(default_factory=set)
    finished: bool = False

    def add(self, x: Line):
        self.lines.append(x)
        if x.host:
            self.hosts.add(x.host)
        self.tokens |= x.tokens
        self.files |= x.files
        if x.kind in ('result', 'submitted', 'committed', 'pushed', 'pr'):
            self.finished = True


def link_features(x: Line, c: Cluster, rank: int, source: str) -> dict:
    last = c.lines[-1]
    f = {'bias': 1.0}
    f['same_host_last'] = float(bool(x.host) and x.host == last.host)
    f['host_in'] = float(bool(x.host) and x.host in c.hosts)
    f['tok_cluster'] = jaccard(x.tokens, c.tokens)
    f['tok_recent'] = max(jaccard(x.tokens, y.tokens) for y in c.lines[-3:])
    f['file_overlap'] = float(bool(x.files & c.files))
    f['gap_min'] = min(x.minute - last.minute, 15) / 15
    f['gap_lines'] = min(x.i - last.i, 20) / 20
    f['same_actor'] = float(x.agent == last.agent)
    f['most_recent'] = float(rank == 0)
    f['rank'] = min(rank, 4) / 4
    f['finished'] = float(c.finished)
    f['finished_x_asked'] = float(c.finished and x.kind == 'asked')
    f['x_asked'] = float(x.kind == 'asked')
    f['x_opened'] = float(x.kind == 'opened')
    f['x_opened_new_host'] = float(x.kind == 'opened' and x.host not in c.hosts)
    f['x_result'] = float(x.kind in ('result', 'committed', 'pushed', 'pr'))
    f['x_result_recent'] = float(x.kind in ('result', 'committed', 'pushed', 'pr') and rank == 0)
    f['size'] = math.log1p(len(c.lines)) / 3
    f['coding'] = float(source == 'coding')
    f['coding_x_asked_finished'] = float(source == 'coding' and x.kind == 'asked' and c.finished)
    return f


def candidates(clusters: list[Cluster], x: Line, max_open: int = 6):
    """Open clusters, most recent first (by their last line)."""
    order = sorted(range(len(clusters)), key=lambda k: -clusters[k].lines[-1].i)[:max_open]
    return [(k, r) for r, k in enumerate(order)]


# ------------------------------------------------------------------ 3/4. task-level
def task_features(c: Cluster, L: list[Line]) -> dict:
    ls = c.lines
    kinds = [y.kind for y in ls]
    checks = [y for y in ls if y.kind == 'ran' and y.check]
    last_check = checks[-1].outcome if checks else ''
    f = {'bias': 1.0}
    for k in ('result', 'submitted', 'committed', 'pushed', 'pr'):
        f[f'has_{k}'] = float(k in kinds)
    f['last_check_ok'] = float(last_check == 'ok')
    f['last_check_failed'] = float(last_check == 'failed')
    f['no_check'] = float(not checks)
    f['ends_typed'] = float(kinds[-1] == 'typed')
    f['ends_opened'] = float(kinds[-1] in ('opened', 'read'))
    clicks = [y for y in ls if y.kind in ('clicked', 'submitted')]
    f['last_click_finishes'] = float(bool(clicks) and bool(FINISH_WORDS.search(clicks[-1].text)))
    f['any_edit'] = float(any(k in ('edited', 'wrote', 'typed') for k in kinds))
    f['only_reading'] = float(all(k in ('opened', 'back', 'read', 'asked', 'scrolled', 'ran', 'planned') for k in kinds))
    f['n_lines'] = math.log1p(len(ls))
    f['added'] = math.log1p(sum(y.added for y in ls))
    f['removed'] = math.log1p(sum(y.removed for y in ls))
    f['n_files'] = math.log1p(len({fl for y in ls for fl in y.files if y.kind in ('edited', 'wrote')}))
    f['n_typed'] = math.log1p(kinds.count('typed'))
    f['n_opened'] = math.log1p(kinds.count('opened'))
    f['n_checks'] = math.log1p(len(checks))
    f['n_failed'] = math.log1p(sum(1 for y in checks if y.outcome == 'failed'))
    f['duration'] = math.log1p(ls[-1].minute - ls[0].minute)
    f['agent_share'] = sum(y.agent for y in ls) / len(ls)
    f['coding'] = float(any(k in ('edited', 'wrote', 'ran', 'committed') for k in kinds))
    return f


PAST = {'fix': 'Fixed', 'add': 'Added', 'refactor': 'Refactored', 'update': 'Updated', 'upgrade': 'Upgraded', 'bump': 'Upgraded',
        'write': 'Wrote', 'document': 'Documented', 'remove': 'Removed', 'rename': 'Renamed', 'implement': 'Implemented',
        'investigate': 'Investigated', 'find': 'Investigated', 'make': 'Made', 'create': 'Created', 'move': 'Moved',
        'build': 'Built', 'clean': 'Cleaned up', 'improve': 'Improved', 'migrate': 'Migrated', 'test': 'Tested'}


def past(sentence: str) -> str:
    s = re.sub(r'^(please|can you|could you|would you|i need you to|let\'?s|help me)\s+', '', sentence.strip(), flags=re.I)
    s = re.sub(r'^(find out|figure out|check)\s+', 'investigate ', s, flags=re.I)
    w = s.split(' ', 1)
    v = PAST.get(w[0].lower())
    s = f'{v} {w[1]}' if v and len(w) > 1 else s
    s = re.split(r'[.?!]\s', s)[0].rstrip('.?!')
    return s[:1].upper() + s[1:]


def extract_title(c: Cluster) -> str:
    """Extractive title: a commit message, else the request, else the most telling browser action."""
    for y in reversed(c.lines):
        m = re.match(r'^(?:\[Agent\] )?Committed "(.+?)"', y.text)
        if m:
            return past(m.group(1))
    for y in c.lines:
        m = re.match(r'^Asked:? "(.+?)"', y.text)
        if m:
            return past(m.group(1))
    # Browser: the submit/finishing click, else the first typed field, else the page.
    body = lambda y: re.sub(r'^\[(Agent|AI)\] ', '', y.text)
    for y in reversed(c.lines):
        if y.kind == 'submitted':
            return f'Submitted {QUOTED.findall(body(y))[0]}' if QUOTED.findall(body(y)) else 'Submitted a form'
    for y in reversed(c.lines):
        if y.kind == 'clicked' and FINISH_WORDS.search(body(y)):
            q = QUOTED.findall(body(y))
            where = q[1] if len(q) > 1 else ''
            return f'{q[0]} in {where}'.strip() if q else 'Finished a task'
    for y in c.lines:
        if y.kind == 'typed':
            q = QUOTED.findall(body(y))
            return f'Entered {q[-1][:40]} in {q[0]}' if len(q) >= 2 else 'Filled in a form'
    for y in c.lines:
        if y.kind == 'opened':
            q = QUOTED.findall(body(y))
            return f'Visited {q[0]}' if q else 'Browsed'
    return 'Worked on something'


# ------------------------------------------------------------------ linear models (portable to JS)
def sigmoid(z: float) -> float:
    return 1 / (1 + math.exp(-max(-30, min(30, z))))


def dot(w: dict, f: dict) -> float:
    return sum(w.get(k, 0.0) * v for k, v in f.items())


class Deriver:
    """Weights: {'noise': {feat: w}, 'link': {...}, 'complete': {...}, 'estimate': {...}, 'thresholds': {...}}."""

    def __init__(self, weights: dict | None = None):
        self.w = weights or {}

    @classmethod
    def load(cls, path: str) -> 'Deriver':
        with open(path) as f:
            return cls(json.load(f))

    def p_noise(self, L, j):
        return sigmoid(dot(self.w['noise'], noise_features(L, j)))

    def p_link(self, x, c, rank, source):
        return sigmoid(dot(self.w['link'], link_features(x, c, rank, source)))

    def derive(self, lines: list[str], source: str = 'browser', link_fn=None, noise_fn=None) -> list[dict]:
        L = parse(lines)
        th = self.w.get('thresholds', {})
        noise_fn = noise_fn or (lambda L, j: self.p_noise(L, j) > th.get('noise', 0.5))
        link_fn = link_fn or (lambda x, c, r: self.p_link(x, c, r, source))
        return decode(L, source, noise_fn, link_fn, th.get('link', 0.5), self)


def decode(L, source, is_noise, p_link, link_th, model=None) -> list[dict]:
    clusters: list[Cluster] = []
    for j, x in enumerate(L):
        if x.kind == 'header' or is_noise(L, j):
            continue
        best, bp = None, link_th
        for k, r in candidates(clusters, x):
            p = p_link(x, clusters[k], r)
            if p > bp:
                best, bp = k, p
        if best is None:
            clusters.append(Cluster())
            best = len(clusters) - 1
        clusters[best].add(x)
    tasks = []
    for c in clusters:
        tf = task_features(c, L)
        if model and 'complete' in model.w:
            done = sigmoid(dot(model.w['complete'], tf)) > 0.5
            est = round(math.expm1(max(0.0, dot(model.w['estimate'], tf))))
        else:
            done = bool(tf['has_result'] or tf['has_committed'] or tf['has_submitted'] or tf['last_check_ok'])
            est = None
        reading = tf['only_reading'] and source == 'browser'
        tasks.append(dict(title=extract_title(c), kind='browsing' if reading else 'task', completed=bool(done and not reading),
                          estimate_min=est, lines=[y.i for y in c.lines], from_min=c.lines[0].minute, to_min=c.lines[-1].minute,
                          method='ai' if tf['agent_share'] > 0.8 else 'assisted' if tf['agent_share'] > 0.2 else 'manual'))
    return tasks


# ------------------------------------------------------------------ unsupervised baseline
HAND_LINK = {'bias': -1.2, 'same_host_last': 1.2, 'host_in': 0.8, 'tok_cluster': 1.5, 'tok_recent': 1.5, 'file_overlap': 1.0,
             'gap_min': -2.0, 'most_recent': 1.0, 'finished': -0.6, 'finished_x_asked': -2.5, 'x_opened_new_host': -1.5,
             'x_result_recent': 2.0, 'coding_x_asked_finished': -1.0}
HAND_NOISE = {'bias': -2.0, 'generic': 3.0, 'host_single': 1.5, 'near_overlap': -2.0, 'short_ask': 2.5, 'host_change_both': 1.0}


def heuristic() -> Deriver:
    """No labels: hand-set weights on the same features. The floor a trained model must clear."""
    return Deriver({'noise': HAND_NOISE, 'link': HAND_LINK, 'thresholds': {'noise': 0.5, 'link': 0.5}})
