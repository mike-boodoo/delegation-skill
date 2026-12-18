#!/usr/bin/env python3
"""Reference OS-level recorder for Delegation Skill.

Watches your screen while you work on a task someone delegated to you, and reports what it sees
to the site. The site's model judges it with the same rule as the in-app browser, so a task you
started in the app can be finished here, and everything (progress, the verdict trace, active time,
velocity) lands on the same task in your account.

Standard library only. Screenshots come from the system's own tool:
  macOS: screencapture   Windows: PowerShell   Linux: grim, gnome-screenshot, spectacle, scrot or import
The title of the window in front is sent too where it can be read (macOS, Linux with xdotool).

  python recorder.py --site https://delegation-skill.vercel.app login     # shows a code to approve
  python recorder.py tasks                                                # your tasks
  python recorder.py watch <task id> [--every 20]                         # report until it's done
  python recorder.py logout

The session is kept in ~/.config/delegation-skill/session.json (readable only by you).
Nothing is recorded while `watch` isn't running. Screenshots are sent to the site only.
"""

import argparse
import base64
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

UA = "delegation-skill-os-recorder/1.0"
STATE = os.path.join(os.path.expanduser("~"), ".config", "delegation-skill", "session.json")
MAX_IMAGE = 2_500_000  # bytes, before base64


# ------------------------------------------------------------------ http & session
def http(method, url, body=None, token=None, apikey=None):
    headers = {"Accept": "application/json", "User-Agent": UA}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if apikey:
        headers["apikey"] = apikey
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"null")
        except ValueError:
            return e.code, None


def load():
    try:
        with open(STATE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def save(state):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    fd = os.open(STATE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(state, f)


def token(state):
    """A fresh access token, refreshing the device's own session when it is about to expire."""
    if time.time() < state.get("expires_at", 0) - 60:
        return state["access_token"]
    status, s = http("POST", f"{state['supabase_url']}/auth/v1/token?grant_type=refresh_token",
                     {"refresh_token": state["refresh_token"]}, apikey=state["anon_key"])
    if status != 200 or not s or not s.get("access_token"):
        sys.exit("The session ended. Run `login` again.")
    state.update(access_token=s["access_token"], refresh_token=s["refresh_token"],
                 expires_at=s.get("expires_at") or time.time() + s.get("expires_in", 3600))
    save(state)
    return state["access_token"]


def api(state, method, path, body=None):
    status, out = http(method, state["site"] + path, body, token(state))
    if status >= 400:
        raise RuntimeError((out or {}).get("error") or f"HTTP {status}")
    return out


# ------------------------------------------------------------------ capture
def screenshot():
    """A screenshot of the whole screen as a JPEG or PNG data URL, or None."""
    tmp = tempfile.mkdtemp()
    system = platform.system()
    try:
        if system == "Darwin":
            path = os.path.join(tmp, "s.jpg")
            cmds = [["screencapture", "-x", "-t", "jpg", path]]
        elif system == "Windows":
            path = os.path.join(tmp, "s.png")
            ps = ("Add-Type -AssemblyName System.Windows.Forms,System.Drawing;"
                  "$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;"
                  "$i=New-Object System.Drawing.Bitmap $b.Width,$b.Height;"
                  "$g=[System.Drawing.Graphics]::FromImage($i);$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);"
                  f"$i.Save('{path}');")
            cmds = [["powershell", "-NoProfile", "-Command", ps]]
        else:
            path = os.path.join(tmp, "s.png")
            cmds = [["grim", path], ["gnome-screenshot", "-f", path], ["spectacle", "-b", "-n", "-o", path],
                    ["scrot", "-o", path], ["import", "-window", "root", path]]
        for cmd in cmds:
            if not shutil.which(cmd[0]):
                continue
            if subprocess.run(cmd, capture_output=True, timeout=20).returncode == 0 and os.path.exists(path):
                with open(path, "rb") as f:
                    data = f.read()
                if len(data) > MAX_IMAGE:
                    return None  # too large to send; the window title still goes
                kind = "jpeg" if path.endswith(".jpg") else "png"
                return f"data:image/{kind};base64," + base64.b64encode(data).decode()
        return None
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def window_title():
    system = platform.system()
    try:
        if system == "Darwin":
            script = ('tell application "System Events" to set p to first application process whose frontmost is true\n'
                      'set n to name of p\ntry\nset w to name of front window of p\non error\nset w to ""\nend try\n'
                      'return n & " — " & w')
            return subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=5).stdout.strip()
        if shutil.which("xdotool"):
            return subprocess.run(["xdotool", "getactivewindow", "getwindowname"], capture_output=True, text=True, timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


# ------------------------------------------------------------------ commands
def login(site, name):
    site = site.rstrip("/")
    status, d = http("POST", f"{site}/api/device/start", {"name": name})
    if status != 200:
        sys.exit((d or {}).get("error") or f"Couldn't start sign-in (HTTP {status})")
    print(f"\nOn a device where you're signed in, open:\n  {d['verification_uri_complete']}\n"
          f"and check it shows the code  {d['user_code']}\n", file=sys.stderr)
    deadline = time.time() + d["expires_in"]
    while time.time() < deadline:
        time.sleep(d.get("interval", 5))
        status, p = http("POST", f"{site}/api/device/poll", {"device_code": d["device_code"]})
        if status != 200:
            sys.exit((p or {}).get("error") or f"Sign-in failed (HTTP {status})")
        if p["status"] == "pending":
            continue
        if p["status"] != "approved":
            sys.exit(f"Sign-in {p['status']}.")
        s = p["session"]
        save({"site": site, "supabase_url": p["supabase_url"], "anon_key": p["supabase_anon_key"],
              "access_token": s["access_token"], "refresh_token": s["refresh_token"],
              "expires_at": s.get("expires_at") or time.time() + s.get("expires_in", 3600),
              "email": s["user"].get("email")})
        print(f"Signed in as {s['user'].get('email')}.", file=sys.stderr)
        return
    sys.exit("The code expired. Run login again.")


def tasks(state):
    d = api(state, "GET", "/api/tasks")
    for t in d["assigned"]:
        print(f"{t['id']}  {t['status']:<9} {t['progress'] or 0:>3}%  {t['title']}")
    if not d["assigned"]:
        print("No tasks for you.", file=sys.stderr)


def watch(state, task_id, every, method):
    print(f"Watching your screen for task {task_id} every {every}s. Ctrl+C stops.", file=sys.stderr)
    last = time.time()
    while True:
        image = screenshot()
        title = window_title()
        now = time.time()
        body = {"task_id": task_id, "source": "os", "active_seconds": min(120, round(now - last)),
                "text": f"Window in front: {title or '(unknown)'}"}
        if image:
            body["image"] = image
        if method:
            body["work_method"] = method
        last = now
        try:
            r = api(state, "POST", "/api/observe", body)
        except RuntimeError as e:
            print(f"  ! {e}", file=sys.stderr)
            if any(w in str(e).lower() for w in ("accept the task", "already done", "not found", "only the person", "the task is")):
                return
            time.sleep(every)
            continue
        v = r["verdict"]
        print(f"  {v['progress']:>3}%  {v['activity']}" + (f"  (looks done, confirming {r['streak']}/2)" if r["streak"] and not r["finished"] else ""), file=sys.stderr)
        if r["finished"]:
            print("Done: sent to the person who delegated it for review.", file=sys.stderr)
            return
        time.sleep(every)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--site", default=os.environ.get("DELEGATION_SITE", "https://delegation-skill.vercel.app"))
    sub = ap.add_subparsers(dest="cmd", required=True)
    lg = sub.add_parser("login")
    lg.add_argument("--name", default=f"Screen recorder on {platform.node() or platform.system()}")
    sub.add_parser("tasks")
    w = sub.add_parser("watch")
    w.add_argument("task_id")
    w.add_argument("--every", type=int, default=20, help="seconds between observations (default 20)")
    w.add_argument("--method", choices=["manual", "ai", "ai_assisted"], help="how the work is being done")
    sub.add_parser("logout")
    a = ap.parse_args()

    if a.cmd == "login":
        return login(a.site, a.name)
    if a.cmd == "logout":
        if os.path.exists(STATE):
            os.remove(STATE)
        return print("Signed out on this computer.", file=sys.stderr)
    state = load()
    if not state:
        sys.exit("Not signed in. Run `login` first.")
    if a.cmd == "tasks":
        return tasks(state)
    try:
        watch(state, a.task_id, max(5, a.every), a.method)
    except KeyboardInterrupt:
        print("\nStopped.", file=sys.stderr)


if __name__ == "__main__":
    main()
