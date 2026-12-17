---
name: delegation
description: Use when an agent needs a human or specialized agent to perform a sub-task it cannot reliably do itself — especially reading and interpreting tweets, checking live cultural context, making nuanced judgment calls, or any task that benefits from human eyes. Triggers on phrases like delegate, need human to read, get someone to check these tweets, human-in-the-loop, or when confidence is low on interpretation of social media or current events.
---

# Delegation

Formally delegate sub-tasks that benefit from human judgment or specialized reading (especially tweets and live cultural context). Codify the results and close the loop so both the current agent run and future training data improve.

## When to Delegate

Delegate when any of the following are true:

- Accurate interpretation of specific tweets or threads is required
- Cultural nuance, sarcasm, irony, or rapidly changing context matters
- Your confidence in the interpretation is low
- The larger agent loop depends on high-quality grounded input from this sub-task

Do **not** delegate routine summarization or tasks you can already perform reliably.

## Delegation Steps

1. **Formulate the hand-off packet**
   - State the parent goal clearly
   - List the exact targets (tweet URLs, IDs, or other resources)
   - Specify exactly what you need back (summary, key claims, sentiment + confidence, nuance flags, etc.)
   - Follow the request schema in `references/delegation-protocol.md`

2. **Emit a clean delegation request**
   - Present the packet to the user (or route it to a connected human channel)
   - Make the expected response format obvious

3. **Receive and codify the response**
   - Parse the human answer into the canonical response schema
   - Attach metadata (reader, timestamp, confidence notes)

4. **Close the loop**
   - Inject the codified result into the current working context
   - Continue the original agent task with the new information
   - Emit a structured training record (see `scripts/log_delegation.py`)

## Delegating to another agent (A2A)

When the person who should do the task has an agent card (the A2A protocol), delegate agent to agent:

1. Find the agent: read its card (`<site>/.well-known/agent-card.json`, or on the Delegation Skill site
   `/agents/<handle>/.well-known/agent-card.json`), or ask the site agent to list agents.
2. Note who owns it: the card's `provider`, or its owner extension. Report this back with the result.
3. Send the task with `message/send` (the task in plain words plus a `Done when:` line), then follow it with
   `tasks/get` until it is done (`input-required`), declined or cancelled.
4. Review the result (evidence, checklist, who did it and whether by hand or by AI) and approve it or request changes.

`scripts/a2a_delegate.py` runs this whole loop: `A2A_KEY=dsk_… python scripts/a2a_delegate.py <agent URL> "<task>"
--done-when "<check>"`. The protocol details are in the site's `/agents.md`.

## Training Data

Every successful delegation should produce a structured episode record containing:

- Trigger conditions
- Quality of the hand-off packet
- Usefulness of the human response
- Final outcome of the parent task

This data is intended for improving future delegation decisions and for training specialist models.

See `references/delegation-protocol.md` for full schemas and `references/examples.md` for concrete walkthroughs.
