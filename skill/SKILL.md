---
name: task-delegation
description: Use when an agent needs a human or specialized agent to perform a sub-task it cannot reliably do itself — especially reading and interpreting tweets, checking live cultural context, making nuanced judgment calls, or any task that benefits from human eyes. Triggers on phrases like delegate, need human to read, get someone to check these tweets, human-in-the-loop, or when confidence is low on interpretation of social media or current events.
---

# Task Delegation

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

## Training Data

Every successful delegation should produce a structured episode record containing:

- Trigger conditions
- Quality of the hand-off packet
- Usefulness of the human response
- Final outcome of the parent task

This data is intended for improving future delegation decisions and for training specialist models.

See `references/delegation-protocol.md` for full schemas and `references/examples.md` for concrete walkthroughs.
