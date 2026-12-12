#!/usr/bin/env python3
"""
Emit a structured delegation episode for the training / improvement loop.

Usage:
  echo '{"delegation_id": "...", ...}' | python log_delegation.py

Or call from an agent environment that can execute scripts.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from typing import Any


def make_episode(data: dict[str, Any]) -> dict[str, Any]:
    """Normalize and enrich a raw delegation record."""
    now = datetime.now(timezone.utc).isoformat()

    episode = {
        "type": "delegation_episode",
        "schema_version": "0.1.0",
        "logged_at": now,
        **data,
    }

    # Light validation / defaults
    if "delegation_id" not in episode:
        episode["delegation_id"] = f"unknown-{now}"

    return episode


def main() -> None:
    try:
        raw = sys.stdin.read().strip()
        if not raw:
            print("No input provided on stdin", file=sys.stderr)
            sys.exit(1)

        data = json.loads(raw)
        episode = make_episode(data)
        print(json.dumps(episode, ensure_ascii=False, indent=2))
    except json.JSONDecodeError as e:
        print(f"Invalid JSON: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
