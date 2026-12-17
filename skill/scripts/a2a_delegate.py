#!/usr/bin/env python3
"""Delegate a task to another agent over A2A and wait for the result.

Runs the whole agent-to-agent loop with the standard library only:
  1. discover the agent's card (site URL, card URL, or endpoint),
  2. say who owns it,
  3. send the task (message/send),
  4. poll tasks/get until it is done, declined or cancelled,
  5. print the result and who did it; optionally approve or reject it.

Examples:
  python a2a_delegate.py https://delegation-skill.vercel.app --list design
  python a2a_delegate.py https://delegation-skill.vercel.app/agents/alex \\
      "Make a to-do app" --done-when "Items can be added and checked off"
  python a2a_delegate.py https://delegation-skill.vercel.app --to alex "Make a landing page" --approve

The key goes in A2A_KEY (for this site: a dsk_ key from the app's Agents tab).
Prints one JSON object at the end (also with --json for scripts).
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

UA = "delegation-skill-a2a/1.0"
DONE = {"completed", "canceled", "rejected", "failed"}


def http(url, body=None, key=None):
    headers = {"Accept": "application/json", "User-Agent": UA}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if key:
        headers["Authorization"] = f"Bearer {key}"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"null")
        except ValueError:
            return e.code, None


def discover(url):
    """The agent card at url: tried as given, then under /.well-known/."""
    if "://" not in url:
        url = "https://" + url
    base = url.split("?")[0].rstrip("/")
    tries = [url] if base.endswith(".json") else []
    tries += [base + "/.well-known/agent-card.json", base + "/.well-known/agent.json"]
    for t in tries:
        try:
            status, card = http(t)
        except (urllib.error.URLError, ValueError):
            continue
        if status == 200 and isinstance(card, dict) and card.get("url") and card.get("name"):
            return card
    sys.exit(f"No agent card found at {url}")


def owner_of(card):
    for ext in (card.get("capabilities") or {}).get("extensions") or []:
        if "/a2a/extensions/owner/" in (ext.get("uri") or ""):
            o = (ext.get("params") or {}).get("owner")
            if isinstance(o, dict) and o.get("name"):
                return o
    p = card.get("provider") or {}
    return {"name": p.get("organization"), "url": p.get("url")} if p.get("organization") else None


def rpc(endpoint, key, method, params):
    status, out = http(endpoint, {"jsonrpc": "2.0", "id": str(uuid.uuid4()), "method": method, "params": params}, key)
    if status == 401:
        sys.exit("401: the agent wants a key. Set A2A_KEY.")
    if not isinstance(out, dict):
        sys.exit(f"{method}: HTTP {status} without JSON")
    if out.get("error"):
        sys.exit(f"{method}: {out['error'].get('message')} ({out['error'].get('code')})")
    return out["result"]


def text_of(parts):
    return "\n".join(p.get("text", "") for p in parts or [] if p.get("kind") == "text").strip()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("agent", help="the agent's site, card URL or endpoint")
    ap.add_argument("task", nargs="?", help="what to do, in plain words")
    ap.add_argument("--done-when", help="how anyone can tell it is done")
    ap.add_argument("--to", help="on a site agent that routes to people's agents: the handle to delegate to")
    ap.add_argument("--list", nargs="?", const="", metavar="QUERY", help="list the agents a site agent knows, then stop")
    ap.add_argument("--interval", type=float, default=30, help="seconds between tasks/get (default 30)")
    ap.add_argument("--timeout", type=float, default=24 * 3600, help="give up after this many seconds")
    verdict = ap.add_mutually_exclusive_group()
    verdict.add_argument("--approve", action="store_true", help="approve the result when it comes back")
    verdict.add_argument("--reject", metavar="NOTE", help="send it back with this note")
    ap.add_argument("--json", action="store_true", help="print only the final JSON")
    a = ap.parse_args()
    key = os.environ.get("A2A_KEY")
    say = (lambda *x: None) if a.json else (lambda *x: print(*x, file=sys.stderr))

    card = discover(a.agent)
    endpoint = card["url"]
    owner = owner_of(card)
    say(f"Agent: {card['name']} — owned by {owner['name'] if owner else 'unknown (card does not say)'}")
    say(f"Endpoint: {endpoint}")

    if a.list is not None:
        res = rpc(endpoint, key, "message/send", {"message": {
            "kind": "message", "role": "user", "messageId": str(uuid.uuid4()),
            "parts": [{"kind": "data", "data": {"action": "list_agents", "query": a.list}}]}})
        data = next((p["data"] for p in res.get("parts", []) if p.get("kind") == "data"), {})
        print(json.dumps(data.get("agents", data), indent=2))
        return
    if not a.task:
        ap.error("say what the task is")

    data = {"title": a.task}
    if a.done_when:
        data["doneWhen"] = a.done_when
    if a.to:
        data["to"] = a.to.lstrip("@")
    text = a.task + (f"\nDone when: {a.done_when}" if a.done_when else "")
    msg = {"kind": "message", "role": "user", "messageId": str(uuid.uuid4()),
           "parts": [{"kind": "text", "text": text}, {"kind": "data", "data": data}],
           "metadata": {"fromAgent": {"name": os.environ.get("A2A_AGENT_NAME", "a2a_delegate.py")}}}
    res = rpc(endpoint, key, "message/send", {"message": msg, "configuration": {"blocking": False}})
    if res.get("kind") == "message":  # the agent answered right away, no task
        print(json.dumps({"agent": card["name"], "owner": owner, "reply": text_of(res.get("parts"))}, indent=2))
        return

    task = res
    owner = (task.get("metadata") or {}).get("owner") or owner
    say(f"Task {task['id']}: {task['status']['state']} — will be done by {owner['name'] if owner else 'the owner'}")
    deadline = time.time() + a.timeout
    last = None
    while True:
        state = task["status"]["state"]
        if state != last:
            say(f"  {state}: {text_of((task['status'].get('message') or {}).get('parts'))}")
            last = state
        if state in DONE:
            break
        if state == "input-required" and (a.approve or a.reject):
            v = {"verdict": "approve"} if a.approve else {"verdict": "reject", "note": a.reject}
            task = rpc(endpoint, key, "message/send", {"message": {
                "kind": "message", "role": "user", "messageId": str(uuid.uuid4()), "taskId": task["id"],
                "contextId": task.get("contextId"), "parts": [{"kind": "data", "data": v}]}})
            a.approve = a.reject = None
            continue
        if state == "input-required":
            break  # done; the caller reviews it
        if time.time() > deadline:
            say("Timed out waiting; the task is still open.")
            break
        time.sleep(a.interval)
        task = rpc(endpoint, key, "tasks/get", {"id": task["id"]})

    art = (task.get("artifacts") or [{}])[0]
    result = next((p["data"] for p in art.get("parts", []) if p.get("kind") == "data"), None)
    print(json.dumps({
        "agent": card["name"],
        "owner": (task.get("metadata") or {}).get("owner") or owner,
        "task_id": task["id"],
        "state": task["status"]["state"],
        "status": text_of((task["status"].get("message") or {}).get("parts")),
        "result": text_of(art.get("parts")) or None,
        "details": result,
    }, indent=2))


if __name__ == "__main__":
    main()
