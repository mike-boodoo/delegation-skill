#!/usr/bin/env python3
"""Synthetic sessions with exact labels, for training and testing task derivation.

Real recordings come with silver labels at best (the model's own answer) and gold labels only when a person
corrects them. Synthetic sessions are the opposite: unrealistic in places, but every line's task is known. They
are for learning the structure of the problem (which lines are noise, which go together across tab switches,
what finishing looks like) and for testing that a model generalizes to task *families* it never saw: families
are split, not sessions, so the test set has sites and kinds of work that are absent from training.

Each session is written in the recorders' own line formats:
  browser  extension/lib/recorder.js + logger.js:  [+3] Opened "Inbox" mail.example.com/inbox,
           [+3] Clicked button "Archive" › row "…" › table "Inbox", [+4] Result: removed 2 rows …
  coding   clients/agent-connector/delegation-agent.mjs:  [+0] Asked: "…", [+1] [Agent] Edited src/a.js (+12 −3),
           [+2] [Agent] Ran `npm test` → failed: 2 failed, [+5] Committed "…"

  python3 ml/derive/synth.py --sessions 600 --out data/synth.jsonl [--seed 7]
"""
from __future__ import annotations

import argparse
import json
import random
import sys

# ------------------------------------------------------------------ vocabulary
PEOPLE = ['Sam', 'Priya', 'Jordan', 'Alex', 'Mei', 'Omar', 'Lena', 'Diego', 'Ana', 'Kofi']
COMPANIES = ['Acme', 'Globex', 'Initech', 'Umbrella Labs', 'Stark Freight', 'Northwind', 'Hooli', 'Vandelay']
ROLES = ['Senior Engineer', 'Product Designer', 'Data Analyst', 'Staff Engineer', 'Product Manager', 'QA Lead']
CITIES = ['Lisbon', 'Kyoto', 'Denver', 'Oslo', 'Nairobi', 'Montreal', 'Seville', 'Hanoi']
PRODUCTS = ['standing desk', 'noise-cancelling headphones', 'ergonomic chair', 'USB-C dock', 'monitor arm', 'air purifier']
TOPICS = ['Q3 launch', 'onboarding flow', 'pricing page', 'hiring plan', 'offsite agenda', 'API migration']
NEWSLETTERS = ['Substack · Weekly digest', 'Morning Brew', 'Product Hunt Daily', 'LinkedIn · Jobs for you', 'Medium Daily']
FEATURES = ['CSV export', 'dark mode', 'password reset', 'rate limiting', 'search filters', 'audit log', 'webhooks']
BUGS = ['login redirect loop', 'flaky payment test', 'timezone off-by-one', 'memory leak in the worker',
        'broken pagination', 'race in the cache', 'crash on empty input']
MODULES = ['auth', 'billing', 'reports', 'search', 'api', 'worker', 'ui', 'db']

pick = random.choice


def files_for(mod: str, n: int) -> list[str]:
    stems = ['index', 'handler', 'service', 'utils', 'model', 'routes', 'view', 'store', 'client']
    ext = pick(['.ts', '.js', '.py', '.go'])
    out = sorted({f'src/{mod}/{pick(stems)}{ext}' for _ in range(n)})
    return out


# ------------------------------------------------------------------ browser task families
# Each family returns (task, steps). steps: [(minutes after the previous step, text, actor)], where actor is
# 'user' or 'agent'. The last step(s) marked by `finish` are what shows completion; incomplete instances drop them.
def b_archive_newsletters():
    host = pick(['mail.example.com', 'inbox.fastmail.test', 'outlook.example.org'])
    picks = random.sample(NEWSLETTERS, random.randint(2, 4))
    steps = [(0, f'Opened "Inbox (23)" {host}/inbox')]
    for p in picks:
        steps.append((0.3, f'Checked checkbox "" › row "{p} · 9:{random.randint(10, 59)} AM" › table "Inbox"'))
    steps.append((0.2, 'Clicked button "Archive" › toolbar "Inbox actions"'))
    finish = [(0.1, f'Result: removed {len(picks)} rows from table "Inbox": "{picks[0]}"')]
    return dict(title=f'Archived {len(picks)} newsletters from the inbox', category='communication', estimate=2,
                host=host), steps, finish


def b_reply_email():
    host = pick(['mail.example.com', 'inbox.fastmail.test'])
    who, topic = pick(PEOPLE), pick(TOPICS)
    steps = [(0, f'Opened "Inbox (12)" {host}/inbox'),
             (0.4, f'Clicked row "{who} · Re: {topic} timeline · 10:02 AM" › table "Inbox"'),
             (0.5, f'Opened "Re: {topic} timeline - {who}" {host}/inbox/thread'),
             (0.8, 'Clicked button "Reply" › region "Message actions"'),
             (1.5, f'Typed in textbox "Message body" › dialog "Reply": "Thanks {who}, Thursday works. I will send the {topic} draft by noon"')]
    finish = [(0.3, 'Clicked button "Send" › dialog "Reply"'), (0.1, 'Result: dialog "Reply" closed; "Message sent" showed')]
    return dict(title=f'Replied to {who} about the {topic} timeline', category='communication', estimate=5, host=host), steps, finish


def b_apply_job():
    host = pick(['jobs.linkedin.test', 'careers.example.com', 'boards.greenhouse.test'])
    role, co = pick(ROLES), pick(COMPANIES)
    steps = [(0, f'Opened "Jobs | {role}" {host}/jobs'),
             (0.6, f'Clicked listitem "{role} · {co} · Remote" › list "Search results"'),
             (0.7, f'Clicked button "Easy Apply" › region "{role} at {co}"'),
             (0.8, f'Typed in textbox "Phone" › dialog "Apply to {co}": "555-0100"'),
             (0.6, f'Selected option "Resume_2026.pdf" › group "Resume" › dialog "Apply to {co}"'),
             (1.2, f'Typed in textbox "Why are you interested?" › dialog "Apply to {co}": "I have shipped similar systems at scale"')]
    finish = [(0.4, f'Submitted form "Apply to {co}"'), (0.1, f'Result: listitem "{role} · {co}" now shows "Applied"')]
    return dict(title=f'Applied to the {role} role at {co}', category='admin', estimate=12, host=host), steps, finish


def b_book_flight():
    host = pick(['flights.example.travel', 'www.skyfares.test'])
    city = pick(CITIES)
    steps = [(0, f'Opened "Cheap flights" {host}'),
             (0.5, f'Typed in combobox "Where to?" › search "Flight search": "{city}"'),
             (0.3, f'Clicked option "{city} (all airports)" › listbox "Destinations"'),
             (0.4, 'Clicked button "Search" › search "Flight search"'),
             (1.5, f'Opened "Flights to {city}" {host}/results'),
             (1.0, f'Clicked row "Nonstop · 7h 40m · $642" › table "Best departing flights"'),
             (1.2, f'Typed in textbox "Passenger name" › form "Traveler details": "J. Doe"')]
    finish = [(0.6, 'Clicked button "Pay and book" › form "Payment"'), (0.2, 'Result: "Booking confirmed" showed; heading "Your trip is booked"')]
    return dict(title=f'Booked a flight to {city}', category='personal', estimate=20, host=host), steps, finish


def b_compare_products():
    host = pick(['shop.example.com', 'www.megastore.test'])
    prod = pick(PRODUCTS)
    steps = [(0, f'Opened "Search: {prod}" {host}/search')]
    for i in range(random.randint(3, 5)):
        steps.append((random.uniform(0.6, 1.6), f'Opened "{pick(COMPANIES)} {prod} - Model {random.randint(100, 999)}" {host}/p/{random.randint(1000, 9999)}'))
    steps.append((0.5, f'Clicked button "Add to compare" › region "Product details"'))
    finish = [(0.4, f'Clicked button "Add to cart" › region "Product details"'), (0.1, 'Result: "Added to cart" showed; button "Cart (1)"')]
    return dict(title=f'Compared {prod}s and picked one', category='personal', estimate=15, host=host), steps, finish


def b_update_sheet():
    host = 'docs.example.com'
    topic = pick(TOPICS)
    steps = [(0, f'Opened "{topic} budget - Sheets" {host}/spreadsheets/d/1')]
    for _ in range(random.randint(3, 6)):
        steps.append((random.uniform(0.3, 1.0), f'Typed in gridcell "{pick("BCDE")}{random.randint(2, 30)}" › grid "Sheet1": "{random.randint(100, 9000)}"'))
    finish = [(0.2, 'Result: "All changes saved in Drive" showed')]
    return dict(title=f'Updated the {topic} budget sheet', category='data', estimate=10, host=host), steps, finish


def b_write_doc():
    host = 'docs.example.com'
    topic = pick(TOPICS)
    steps = [(0, f'Opened "{topic} plan - Docs" {host}/document/d/7')]
    for para in random.sample(['Goals for the quarter', 'Risks and open questions', 'Timeline and owners', 'What we learned', 'Next steps'], random.randint(2, 4)):
        steps.append((random.uniform(1.0, 3.0), f'Typed in textbox "Document content" › main "{topic} plan": "{para}: …"'))
    finish = [(0.3, 'Clicked button "Share" › banner "Docs"'), (0.3, f'Typed in combobox "Add people" › dialog "Share": "{pick(PEOPLE).lower()}@example.com"'),
              (0.2, 'Clicked button "Send" › dialog "Share"'), (0.1, 'Result: dialog "Share" closed')]
    return dict(title=f'Drafted and shared the {topic} plan', category='writing', estimate=40, host=host), steps, finish


def b_triage_issues():
    host = 'github.com'
    repo = f'{pick(["acme", "globex", "hooli"])}/{pick(MODULES)}'
    steps = [(0, f'Opened "Issues · {repo}" {host}/{repo}/issues')]
    n = random.randint(2, 4)
    for i in range(n):
        bug = pick(BUGS)
        steps += [(0.6, f'Clicked link "{bug.capitalize()}" › row "#{random.randint(100, 999)} {bug}" › list "Issues"'),
                  (0.5, f'Clicked button "Labels" › complementary "Issue sidebar"'),
                  (0.3, f'Checked menuitemcheckbox "bug" › menu "Apply labels"')]
    finish = [(0.2, f'Result: {n} issues now show label "bug"')]
    return dict(title=f'Triaged {n} issues in {repo}', category='coding', estimate=3 * n, host=host), steps, finish


def b_schedule_meeting():
    host = 'calendar.example.com'
    who, topic = pick(PEOPLE), pick(TOPICS)
    steps = [(0, f'Opened "Calendar - Week of May 4" {host}/week'),
             (0.5, 'Clicked gridcell "Thursday 2 PM" › grid "Week"'),
             (0.6, f'Typed in textbox "Add title" › dialog "New event": "{topic} sync"'),
             (0.5, f'Typed in combobox "Add guests" › dialog "New event": "{who}"')]
    finish = [(0.3, 'Clicked button "Save" › dialog "New event"'), (0.1, f'Result: dialog "New event" closed; gridcell "Thursday 2 PM" now shows "{topic} sync"')]
    return dict(title=f'Scheduled a {topic} sync with {who}', category='planning', estimate=4, host=host), steps, finish


def b_post_update():
    host = pick(['social.example.com', 'www.linkedin.test'])
    topic = pick(TOPICS)
    steps = [(0, f'Opened "Feed" {host}/feed'),
             (0.4, 'Clicked button "Start a post" › region "Share box"'),
             (2.0, f'Typed in textbox "What do you want to talk about?" › dialog "Create post": "Excited to share our {topic} is live…"')]
    finish = [(0.3, 'Clicked button "Post" › dialog "Create post"'), (0.1, 'Result: dialog "Create post" closed; "Post successful" showed')]
    return dict(title=f'Posted an update about the {topic}', category='communication', estimate=10, host=host), steps, finish


def b_pay_bill():
    host = pick(['bank.example.com', 'my.utility.test'])
    amt = random.randint(40, 400)
    steps = [(0, f'Opened "Bills and payments" {host}/bills'),
             (0.4, f'Clicked row "Electric · Due May 12 · ${amt}.18" › table "Upcoming bills"'),
             (0.5, 'Clicked button "Pay now" › region "Bill details"'),
             (0.3, f'Selected option "Checking ••12" › group "Pay from" › dialog "Pay bill"')]
    finish = [(0.3, 'Clicked button "Confirm payment" › dialog "Pay bill"'), (0.1, f'Result: row "Electric" now shows "Paid"')]
    return dict(title=f'Paid the ${amt} electric bill', category='admin', estimate=3, host=host), steps, finish


def b_research_topic():
    host = pick(['en.wikipedia.test', 'docs.python.test', 'developer.mozilla.test'])
    topic = pick(['CRDTs', 'OAuth device flow', 'Bloom filters', 'WebSockets', 'vector clocks', 'B-trees'])
    steps = [(0, f'Opened "{topic} - Search" search.example.com/q')]
    for i in range(random.randint(2, 4)):
        steps.append((random.uniform(1.0, 3.0), f'Opened "{topic} · section {i + 1}" {host}/wiki/{topic.replace(" ", "_")}'))
    steps.append((0.5, f'Selected text "{topic} guarantee eventual consistency…" › main "{topic}"'))
    finish = [(0.4, f'Typed in textbox "Note" › main "Notes": "{topic}: key takeaways…"'), (0.1, 'Result: "Saved" showed')]
    return dict(title=f'Researched {topic} and noted the takeaways', category='research', estimate=20, host=host), steps, finish


BROWSER = [b_archive_newsletters, b_reply_email, b_apply_job, b_book_flight, b_compare_products, b_update_sheet,
           b_write_doc, b_triage_issues, b_schedule_meeting, b_post_update, b_pay_bill, b_research_topic]

BROWSER_NOISE = [
    'Opened "YouTube" www.youtube.test', 'Opened "Home / X" x.example.com/home', 'Scrolled main "Feed"',
    'Clicked textbox "Search" › banner "Top bar"', 'Opened "New Tab" newtab', 'Clicked link "Notifications" › navigation "Main"',
    'Opened "Weather - Today" weather.example.com', 'Scrolled region "Comments"', 'Pressed Escape',
]


# ------------------------------------------------------------------ coding task families
def ran(cmd: str, outcome: str) -> str:
    return f'[Agent] Ran `{cmd}` → {outcome}'


def tests(n_ok: int, n_fail: int = 0) -> str:
    return f'failed: {n_fail} failed, {n_ok} passed' if n_fail else f'ok: {n_ok} passed'


def c_fix_bug():
    bug, mod = pick(BUGS), pick(MODULES)
    fs = files_for(mod, random.randint(1, 3))
    tcmd = pick(['npm test', 'pytest -q', 'go test ./...'])
    steps = [(0, f'Asked: "Fix the {bug}. Users keep hitting it in {mod}."'),
             (0.3, f'[Agent] Read and searched {random.randint(3, 9)} times: {", ".join(fs)}, "{bug.split()[0]}"'),
             (0.5, ran(tcmd, tests(random.randint(20, 90), random.randint(1, 3))))]
    add = 0
    for f in fs:
        a, d = random.randint(2, 30), random.randint(0, 12)
        add += a
        steps.append((random.uniform(0.3, 1.5), f'[Agent] Edited {f} (+{a} −{d})'))
    finish = [(0.6, ran(tcmd, tests(random.randint(20, 90)))), (0.3, f'Committed "Fix {bug}"')]
    return dict(title=f'Fixed the {bug}', category='coding', estimate=min(240, 15 + add * 2), host=mod), steps, finish


def c_add_feature():
    feat, mod = pick(FEATURES), pick(MODULES)
    fs = files_for(mod, random.randint(2, 4)) + [f'tests/{mod}/test_{feat.split()[0].lower()}.py']
    steps = [(0, f'Asked: "Add {feat} to {mod}, with tests"'),
             (0.4, f'[Agent] Planned: Look at {mod}; add {feat}; write tests; run the suite')]
    add = 0
    for f in fs:
        a, d = random.randint(10, 120), random.randint(0, 20)
        add += a
        steps.append((random.uniform(0.5, 2.5), f'[Agent] {"Wrote " + f + f" ({a} lines)" if "tests/" in f else "Edited " + f + f" (+{a} −{d})"}'))
    steps.append((0.6, ran('npm run build', 'ok')))
    finish = [(0.5, ran('npm test', tests(random.randint(30, 120)))), (0.2, f'Committed "Add {feat}"'), (0.1, 'Pushed')]
    return dict(title=f'Added {feat} to {mod}', category='coding', estimate=min(480, 30 + add), host=mod), steps, finish


def c_investigate():
    mod = pick(MODULES)
    q = pick(['why requests to {m} are slow', 'where {m} retries are configured', 'how {m} handles auth tokens'])
    q = q.format(m=mod)
    steps = [(0, f'Asked: "Can you find out {q}?"')]
    for _ in range(random.randint(2, 4)):
        steps.append((random.uniform(0.3, 1.0), f'[Agent] Read and searched {random.randint(2, 8)} times: {", ".join(files_for(mod, 2))}'))
    finish = [(0.5, ran(f'git log -5 -- src/{mod}', 'ok'))]
    return dict(title=f'Investigated {q}', category='coding', estimate=15, host=mod), steps, finish


def c_refactor():
    mod = pick(MODULES)
    fs = files_for(mod, random.randint(3, 6))
    steps = [(0, f'Asked: "Refactor {mod} so the handlers share one client"')]
    add = 0
    for f in fs:
        a, d = random.randint(5, 50), random.randint(5, 60)
        add += a
        steps.append((random.uniform(0.3, 1.2), f'[Agent] Edited {f} (+{a} −{d})'))
    steps.append((0.4, ran('npx tsc --noEmit', pick(['ok', 'failed: error TS2345 Argument of type']))))
    steps.append((0.6, f'[Agent] Edited {fs[0]} (+3 −2)'))
    finish = [(0.4, ran('npx tsc --noEmit', 'ok')), (0.3, ran('npm test', tests(random.randint(40, 200)))), (0.2, f'Committed "Refactor {mod} handlers to share a client"')]
    return dict(title=f'Refactored the {mod} handlers onto one client', category='coding', estimate=min(300, 20 + add), host=mod), steps, finish


def c_update_deps():
    pkg = pick(['react', 'express', 'django', 'lodash', 'axios', 'pydantic'])
    steps = [(0, f'Asked: "Bump {pkg} to the latest version and fix anything that breaks"'),
             (0.5, ran(f'npm install {pkg}@latest', 'ok')),
             (0.8, ran('npm test', tests(random.randint(30, 90), random.randint(1, 4)))),
             (0.6, f'[Agent] Edited {pick(files_for(pick(MODULES), 1))} (+{random.randint(2, 15)} −{random.randint(1, 10)})')]
    finish = [(0.5, ran('npm test', tests(random.randint(30, 90)))), (0.2, f'Committed "Upgrade {pkg}"'), (0.3, 'Opened pull request')]
    return dict(title=f'Upgraded {pkg} and fixed the breakages', category='coding', estimate=30, host='deps'), steps, finish


def c_write_docs():
    mod = pick(MODULES)
    steps = [(0, f'Asked: "Write a README section on how {mod} works"'),
             (0.4, f'[Agent] Read and searched {random.randint(3, 7)} times: {", ".join(files_for(mod, 2))}'),
             (1.2, f'[Agent] Edited README.md (+{random.randint(20, 80)} −{random.randint(0, 5)})')]
    finish = [(0.3, f'Committed "Document {mod}"')]
    return dict(title=f'Documented how {mod} works', category='writing', estimate=25, host=mod), steps, finish


def c_ci_fix():
    steps = [(0, 'Asked: "CI is red on main, please fix it"'),
             (0.3, ran('gh run view --log-failed', 'ok')),
             (0.6, ran('npm run lint', 'failed: 3 errors')),
             (0.5, f'[Agent] Edited {pick(files_for(pick(MODULES), 1))} (+{random.randint(1, 6)} −{random.randint(1, 6)})')]
    finish = [(0.4, ran('npm run lint', 'ok')), (0.2, 'Committed "Fix lint errors breaking CI"'), (0.1, 'Pushed')]
    return dict(title='Fixed the lint errors breaking CI', category='coding', estimate=10, host='ci'), steps, finish


def c_add_tests():
    mod = pick(MODULES)
    n = random.randint(3, 12)
    steps = [(0, f'Asked: "Our {mod} code has no tests, add some"'),
             (0.5, f'[Agent] Read and searched {random.randint(2, 6)} times: {", ".join(files_for(mod, 2))}'),
             (1.5, f'[Agent] Wrote tests/{mod}/test_{mod}.py ({random.randint(40, 160)} lines)'),
             (0.5, ran('pytest -q', tests(n - 1, 1))),
             (0.4, f'[Agent] Edited tests/{mod}/test_{mod}.py (+2 −2)')]
    finish = [(0.4, ran('pytest -q', tests(n))), (0.2, f'Committed "Add tests for {mod}"')]
    return dict(title=f'Added {n} tests for {mod}', category='coding', estimate=20 + 4 * n, host=mod), steps, finish


CODING = [c_fix_bug, c_add_feature, c_investigate, c_refactor, c_update_deps, c_write_docs, c_ci_fix, c_add_tests]
CODING_NOISE = ['Asked: "thanks"', 'Asked: "what does this repo do again?"', '[Agent] Read and searched 2 times: package.json, README.md',
                '[Agent] Ran `git status` → ok', '[Agent] Ran `ls` → ok']

# Families held out of training: the test set's ability to generalize to unseen kinds of work.
HELD_OUT = {'b_pay_bill', 'b_post_update', 'b_research_topic', 'c_write_docs', 'c_add_tests'}


# ------------------------------------------------------------------ sessions
def session(source: str, families: list, rng_complete: float = 0.75) -> dict:
    """One stretch: 1-4 tasks, sometimes interleaved (tab switching), with noise lines, some left unfinished."""
    n = random.choice([1, 1, 2, 2, 3, 4]) if source == 'browser' else random.choice([1, 1, 1, 2, 2, 3])
    chosen = [random.choice(families) for _ in range(n)]
    tasks, streams = [], []
    for ti, fam in enumerate(chosen):
        meta, steps, finish = fam()
        done = random.random() < rng_complete
        # An agent sometimes does a browser task for the person (Claude in Chrome); coding is always the agent.
        agent = source == 'browser' and random.random() < 0.2
        seq = steps + (finish if done else [])
        if agent:
            seq = [(dt, t if t.startswith('[Agent]') else f'[Agent] {t}') for dt, t in seq]
        tasks.append(dict(title=meta['title'], category=meta['category'], kind='task', completed=done,
                          estimate_min=meta['estimate'], method='ai' if (agent or source == 'coding') else 'manual',
                          family=fam.__name__, lines=[]))
        streams.append([(dt, t, ti) for dt, t in seq])
    # Interleave: either one after another, or switching between two streams (tabs) at random points.
    order = []
    if len(streams) > 1 and source == 'browser' and random.random() < 0.4:
        a, b = streams[0], streams[1]
        while a or b:
            src = a if (a and (not b or random.random() < 0.55)) else b
            take = random.randint(1, 3)
            order += src[:take]
            del src[:take]
        for s in streams[2:]:
            order += s
    else:
        for s in streams:
            order += s
    # Noise: stray lines between and inside tasks.
    noise = BROWSER_NOISE if source == 'browser' else CODING_NOISE
    out = []
    for item in order:
        if random.random() < 0.12:
            out.append((random.uniform(0.1, 0.8), random.choice(noise), None))
        out.append(item)
    if random.random() < 0.3:
        out.append((random.uniform(0.5, 2), random.choice(noise), None))
    t, lines = 0.0, []
    for i, (dt, text, ti) in enumerate(out):
        t += dt if i else 0
        # In the coding log the first line is the session header the connector writes.
        lines.append(f'[+{int(t)}] {text}')
        if ti is not None:
            tasks[ti]['lines'].append(len(lines) - 1 + (1 if source == 'coding' else 0))
    if source == 'coding':
        lines.insert(0, f'[+0] Session of Claude Code in {random.choice(["shop-api", "dashboard", "infra", "mobile-app"])} (git repository)')
    for tk in tasks:
        nums = tk['lines']
        mins = [int(lines[i][2:lines[i].index(']')]) for i in nums] or [0]
        tk['from_min'], tk['to_min'] = min(mins), max(mins)
    tasks = [tk for tk in tasks if tk['lines']]
    return dict(source=source, minutes=max(1, int(t) + 1), lines=lines, tasks=tasks, label='synthetic')


def generate(n: int, seed: int = 7) -> list[dict]:
    random.seed(seed)
    out = []
    for i in range(n):
        source = 'browser' if i % 2 == 0 else 'coding'
        fams = BROWSER if source == 'browser' else CODING
        held = random.random() < 0.25  # a quarter of sessions use only held-out families: the test split
        pool = [f for f in fams if (f.__name__ in HELD_OUT) == held] or fams
        ex = session(source, pool)
        ex['id'] = f'synth-{i}'
        ex['split'] = 'test' if held else ('dev' if random.random() < 0.1 else 'train')
        out.append(ex)
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--sessions', type=int, default=600)
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--out', default='-')
    a = ap.parse_args(argv)
    rows = generate(a.sessions, a.seed)
    f = sys.stdout if a.out == '-' else open(a.out, 'w')
    for r in rows:
        f.write(json.dumps(r) + '\n')
    if f is not sys.stdout:
        f.close()
        from collections import Counter
        print(f'{len(rows)} sessions → {a.out}  splits: {dict(Counter(r["split"] for r in rows))}', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
