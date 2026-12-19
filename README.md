# Delegation Skill

**An open-source skill for agents that need to formally delegate work to humans (or specialized agents), especially for reading and interpreting tweets and other high-nuance tasks.**

This skill teaches an agent *when* and *how* to hand off a sub-task, how to structure the request, how to codify the human response, and how to log the episode so both the current run and future training loops improve.

## Motivation

Modern agents are powerful but still struggle with:

- Sarcasm, irony, and rapidly shifting cultural context
- High-stakes interpretation of specific social media posts
- Tasks where "I need another set of eyes" is the honest answer

Instead of guessing or hallucinating, the agent can **delegate**. The human (or specialist) provides grounded reading. The result is codified and fed back into the agent loop *and* into a training data stream.

## What's Included

```
skill/
├── SKILL.md                      # Core instructions the agent loads
├── references/
│   ├── delegation-protocol.md    # Request & response schemas
│   └── examples.md               # Concrete walkthroughs
└── scripts/
    ├── log_delegation.py         # Helper to emit structured training records
    └── a2a_delegate.py           # Delegate to another agent over A2A and wait for the result
```

Also in this repo: a voice delegation app (`app/`, see `app/README.md`) where people sign in with Google, GitHub or
email, delegate to each other or to agents (`agents.md`), and keep their tasks, memory and velocity portable across
devices and screen recorders (`portable.md`, reference recorder in `clients/os-recorder/`). Desktop users can do all of
it from their own Chrome with the extension in `extension/`, and coding agents (Claude Code, Codex, Cursor) connect with
`clients/agent-connector/`: they take delegated tasks, and their sessions count toward velocity.

## Quick Start (Grok / compatible agents)

1. Copy the `skill/` directory into your skills folder (for Grok this is typically `~/.grok/skills/` or the equivalent user skills path).
2. The skill becomes available automatically via its description.
3. When the agent decides delegation is appropriate, it will follow the protocol defined in `SKILL.md` and the references.

## Protocol Overview

**Agent → Human request** contains:

- Parent goal
- Exact targets (tweet URLs/IDs, etc.)
- What output is needed
- Preferred response format

**Human → Agent response** contains:

- Structured readings per target
- Sentiment + confidence
- Nuance flags (sarcasm, missing context, etc.)
- Overall confidence and ambiguities

After receipt, the agent:

1. Codifies the response
2. Injects it into working memory
3. Continues the original task
4. Emits a training episode

See `skill/references/delegation-protocol.md` for the full JSON schemas.

## Design Goals

- **Explicit over implicit** — clear hand-off packets instead of vague "can you check this?"
- **Structured for learning** — every episode produces usable training data
- **Progressive** — start with tweet reading, expand to other judgment-heavy tasks
- **Human-friendly** — the request format should be easy for a person to answer

## Roadmap / Ideas

- Multi-reader aggregation and disagreement scoring
- Confidence thresholds that automatically trigger delegation
- Integration with messaging channels (Slack, Discord, email) for async human responses
- Specialist "tweet reader" fine-tunes trained on the collected episodes
- Generalization to document judgment, UI verification, physical-world checks, etc.

## License

MIT — see [LICENSE](LICENSE).

## Contributing

Issues and pull requests are welcome. If you use this in production or extend the protocol, please share what you learned.

---

Built as an experiment in making agent–human collaboration more deliberate and data-rich.
